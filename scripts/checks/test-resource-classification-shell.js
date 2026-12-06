// POSIX shell and bash command-word extraction for requirement derivation:
// scans executed `.sh` scripts, inline `sh -c`/`bash -c` command strings, and
// local shell-wrapper functions against REQUIREMENT_PROGRAMS.

import path from 'node:path';

import {
  REQUIREMENT_MEMBER_EXEC,
  REQUIREMENT_PROGRAMS,
  REQUIREMENT_SHELL_PROGRAMS,
  REQUIREMENT_SHELL_SPAWNS,
  REQUIREMENT_SOURCE_ROOTS,
  REQUIREMENT_SPAWN_CALL_PATTERN,
} from './test-resource-classification-constants.js';
import {
  argumentExpressions, bracketedAt, declaredNames, expressionAt,
  functionParameters, templateStaticText, topLevelStatements,
} from './test-resource-classification-source.js';

const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringMatch = Function.call.bind(String.prototype.match);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringLastIndexOf = Function.call.bind(String.prototype.lastIndexOf);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPop = Function.call.bind(Array.prototype.pop);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySome = Function.call.bind(Array.prototype.some);
const regExpExec = Function.call.bind(RegExp.prototype.exec);

const NEWLINE = '\n';
const EMPTY = '';
const HASH = '#';
const SINGLE_QUOTE = '\'';
const DOUBLE_QUOTE = '"';
const BACKTICK = '`';
const BACKSLASH = '\\';
const DOLLAR = '$';
const OPEN_PAREN = '(';
const CLOSE_PAREN = ')';
const OPEN_BRACE = '{';
const CLOSE_BRACE = '}';
const OPEN_BRACKET = '[';
const SEMICOLON = ';';
const PIPE = '|';
const AMPERSAND = '&';
const LESS_THAN = '<';
const DASH = '-';
const DOUBLE_DASH = '--';
const DEFAULT_SEPARATOR = '=';
const RELATIVE_PREFIX = '.';
const SITE_SEPARATOR = ':';
const POSIX_PATH_SEPARATOR = '/';
const NO_TOKEN = -1;
const MIN_QUOTED_LENGTH = 2;
const PAIR_STEP = 2;
const DECLARATION_LOOKBACK = 16;
const FUNCTION_KEYWORD = 'function';
const CALL_PREFIX = '(?<![.\\w$])';
const CALL_OPEN_SUFFIX = '\\s*\\(';
const GLOBAL_UNICODE = 'gu';
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/gu;
const REGEXP_ESCAPE = '\\$&';

const IDENTIFIER = /[A-Za-z_$][\w$]*/gu;
const IDENTIFIER_EXACT = /^[A-Za-z_$][\w$]*$/u;
const LITERAL_EXPRESSION = /^(?:'((?:\\[\s\S]|[^'\\])*)'|"((?:\\[\s\S]|[^"\\])*)")\s*$/u;
const TEMPLATE_EXPRESSION = /^`(?<body>[^`$]*)`\s*$/u;
const QUOTED_OR_TEMPLATE_CHUNK =
  /'((?:\\[\s\S]|[^'\\])*)'|"((?:\\[\s\S]|[^"\\])*)"|`(?:\\[\s\S]|[^`])*`/gu;
const SHELL_C_FLAG = /^-[A-Za-z]*c$/u;
const EXECUTED_SHELL_SCRIPT =
  /(['"`])((?:\.\.?\/|(?:test|scripts|examples|src)\/)[\w./-]+\.sh)\1/gu;
const PRECEDING_WORD = /([A-Za-z_$][\w$]*)\s*$/u;
const HEREDOC_DELIMITER =
  /^-?\s*(?:\\(?<escaped>[A-Za-z_][\w-]*)|(['"])(?<quoted>[A-Za-z_][\w-]*)\2|(?<bare>[A-Za-z_][\w-]*))/u;
const SHELL_ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const SHELL_TOKEN_WHITESPACE = /\s/u;
const SHELL_KEYWORDS = Object.freeze([
  'if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time', 'coproc',
  'exec', 'nohup', 'nice',
]);
const SHELL_SUDO = 'sudo';
const SHELL_ENV = 'env';
const SHELL_TIMEOUT = 'timeout';
const SHELL_COMMAND = 'command';
const SHELL_XARGS = 'xargs';
const SUDO_ARG_FLAGS = Object.freeze(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T']);
const ENV_ARG_FLAGS = Object.freeze(['-u', '-C', '-S']);
const XARGS_ARG_FLAGS = Object.freeze(['-I', '-n', '-L', '-P', '-d', '-E', '-s']);
const TIMEOUT_ARG_FLAGS = Object.freeze(['-s', '-k', '--signal', '--kill-after']);
const COMMAND_QUERY_FLAGS = Object.freeze(['-v', '-V']);
const COMMAND_PATH_FLAG = '-p';

const sourceRootOf = (modulePath) =>
  arraySome(REQUIREMENT_SOURCE_ROOTS, (prefix) => stringStartsWith(modulePath, prefix));

export function unquotedLiteral(expr) {
  const trimmed = stringTrim(expr);
  const literal = regExpExec(LITERAL_EXPRESSION, trimmed);
  if (literal !== null) return literal[1] ?? literal[2];
  const template = regExpExec(TEMPLATE_EXPRESSION, trimmed);
  return template === null ? null : template.groups.body;
}

function isShellCommentStart(line, index) {
  return line[index] === HASH &&
    (index === 0 || regExpExec(SHELL_TOKEN_WHITESPACE, line[index - 1]) !== null);
}

function stripShellComment(line) {
  let quote = EMPTY;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === BACKSLASH && quote !== SINGLE_QUOTE) index += 1;
    else if (quote !== EMPTY) quote = character === quote ? EMPTY : quote;
    else if (character === SINGLE_QUOTE || character === DOUBLE_QUOTE) quote = character;
    else if (isShellCommentStart(line, index)) return stringSlice(line, 0, index);
  }
  return line;
}

function isUnquotedHeredocAt(line, index) {
  return line[index] === LESS_THAN && line[index + 1] === LESS_THAN &&
    line[index - 1] !== LESS_THAN && line[index + PAIR_STEP] !== LESS_THAN;
}

function findHeredocDelimiter(clean) {
  let quote = EMPTY;
  for (let index = 0; index < clean.length; index += 1) {
    const character = clean[index];
    if (character === BACKSLASH && quote !== SINGLE_QUOTE) index += 1;
    else if (quote !== EMPTY) quote = character === quote ? EMPTY : quote;
    else if (character === SINGLE_QUOTE || character === DOUBLE_QUOTE) quote = character;
    else if (isUnquotedHeredocAt(clean, index)) {
      const match = regExpExec(HEREDOC_DELIMITER, stringSlice(clean, index + PAIR_STEP));
      if (match !== null) {
        return match.groups.escaped ?? match.groups.quoted ?? match.groups.bare;
      }
    }
  }
  return null;
}

function nonHeredocLines(text) {
  const kept = [];
  const lines = stringSplit(text, NEWLINE);
  let delimiter = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (delimiter !== null) {
      if (stringTrim(line) === delimiter) delimiter = null;
      continue;
    }
    const clean = stripShellComment(line);
    arrayPush(kept, {text: clean, line: index + 1});
    const opened = findHeredocDelimiter(clean);
    if (opened !== null) delimiter = opened;
  }
  return kept;
}

function flushShellSegment(segments, buffer) {
  const trimmed = stringTrim(arrayJoin(buffer, EMPTY));
  if (trimmed.length > 0) arrayPush(segments, trimmed);
  buffer.length = 0;
}

function isShellSeparator(character) {
  return character === SEMICOLON || character === PIPE || character === AMPERSAND ||
    character === OPEN_BRACE || character === CLOSE_BRACE;
}

function isArrayAssignmentParen(line, index) {
  return line[index] === OPEN_PAREN && index > 0 && line[index - 1] === DEFAULT_SEPARATOR;
}

function openSubshell(cursor) {
  flushShellSegment(cursor.segments, cursor.buffer);
  arrayPush(cursor.subshells, {quote: cursor.quote, depth: 0});
  cursor.quote = EMPTY;
}

function toggleBacktick(cursor) {
  flushShellSegment(cursor.segments, cursor.buffer);
  if (cursor.backtickQuotes.length > 0 && cursor.quote === EMPTY) {
    cursor.quote = arrayPop(cursor.backtickQuotes);
  } else {
    arrayPush(cursor.backtickQuotes, cursor.quote);
    cursor.quote = EMPTY;
  }
}

function handleOpenParen(cursor, line, index) {
  if (!isArrayAssignmentParen(line, index)) flushShellSegment(cursor.segments, cursor.buffer);
  else arrayPush(cursor.buffer, OPEN_PAREN);
  if (cursor.subshells.length > 0) cursor.subshells[cursor.subshells.length - 1].depth += 1;
}

function handleCloseParen(cursor) {
  flushShellSegment(cursor.segments, cursor.buffer);
  if (cursor.subshells.length === 0) return;
  const top = cursor.subshells[cursor.subshells.length - 1];
  if (top.depth > 0) top.depth -= 1;
  else cursor.quote = arrayPop(cursor.subshells).quote;
}

function handleUnquotedChar(cursor, line, index) {
  const character = line[index];
  if (character === SINGLE_QUOTE || character === DOUBLE_QUOTE) {
    cursor.quote = character;
    arrayPush(cursor.buffer, character);
  } else if (character === OPEN_PAREN) {
    handleOpenParen(cursor, line, index);
  } else if (character === CLOSE_PAREN) {
    handleCloseParen(cursor);
  } else if (isShellSeparator(character)) {
    flushShellSegment(cursor.segments, cursor.buffer);
  } else {
    arrayPush(cursor.buffer, character);
  }
}

function stepShellSegment(cursor, line, index) {
  const character = line[index];
  if (character === BACKSLASH && cursor.quote !== SINGLE_QUOTE) {
    arrayPush(cursor.buffer, stringSlice(line, index, index + PAIR_STEP));
    return 1;
  }
  if (cursor.quote !== SINGLE_QUOTE && character === DOLLAR && line[index + 1] === OPEN_PAREN) {
    openSubshell(cursor);
    return 1;
  }
  if (cursor.quote !== SINGLE_QUOTE && character === BACKTICK) {
    toggleBacktick(cursor);
    return 0;
  }
  if (cursor.quote !== EMPTY) {
    arrayPush(cursor.buffer, character);
    if (character === cursor.quote) cursor.quote = EMPTY;
    return 0;
  }
  handleUnquotedChar(cursor, line, index);
  return 0;
}

function splitShellSegments(line) {
  const cursor = {segments: [], buffer: [], quote: EMPTY, subshells: [], backtickQuotes: []};
  for (let index = 0; index < line.length; index += 1) {
    index += stepShellSegment(cursor, line, index);
  }
  flushShellSegment(cursor.segments, cursor.buffer);
  return cursor.segments;
}

function flushShellToken(tokens, current) {
  if (current.length > 0) {
    arrayPush(tokens, arrayJoin(current, EMPTY));
    current.length = 0;
  }
}

function stepShellToken(cursor, segment, index) {
  const character = segment[index];
  if (character === BACKSLASH && cursor.quote !== SINGLE_QUOTE) {
    if (index + 1 < segment.length) arrayPush(cursor.current, segment[index + 1]);
    return 1;
  }
  if (cursor.quote !== EMPTY) {
    if (character === cursor.quote) cursor.quote = EMPTY;
    else arrayPush(cursor.current, character);
    return 0;
  }
  if (character === SINGLE_QUOTE || character === DOUBLE_QUOTE) cursor.quote = character;
  else if (regExpExec(SHELL_TOKEN_WHITESPACE, character) !== null) {
    flushShellToken(cursor.tokens, cursor.current);
  } else {
    arrayPush(cursor.current, character);
  }
  return 0;
}

function tokenizeShellSegment(segment) {
  const cursor = {tokens: [], current: [], quote: EMPTY};
  for (let index = 0; index < segment.length; index += 1) {
    index += stepShellToken(cursor, segment, index);
  }
  flushShellToken(cursor.tokens, cursor.current);
  return cursor.tokens;
}

function basenameOf(token) {
  const slash = stringLastIndexOf(token, POSIX_PATH_SEPARATOR);
  return slash < 0 ? token : stringSlice(token, slash + 1);
}

function skipFlaggedWrapper(tokens, start, argFlags, allowAssignments) {
  let index = start + 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === DOUBLE_DASH) return index + 1;
    if (arrayIncludes(argFlags, token)) {
      index += PAIR_STEP;
    } else if (stringStartsWith(token, DASH)) {
      index += 1;
    } else if (allowAssignments && regExpExec(SHELL_ASSIGNMENT, token) !== null) {
      index += 1;
    } else {
      return index;
    }
  }
  return index;
}

function skipTimeoutWrapper(tokens, start) {
  return skipFlaggedWrapper(tokens, start, TIMEOUT_ARG_FLAGS, false) + 1;
}

function skipCommandWrapper(tokens, start) {
  let index = start + 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === DOUBLE_DASH) return index + 1;
    if (arrayIncludes(COMMAND_QUERY_FLAGS, token)) return tokens.length;
    if (token === COMMAND_PATH_FLAG) index += 1;
    else return index;
  }
  return index;
}

function advanceWrapperToken(tokens, index) {
  const token = tokens[index];
  const base = basenameOf(token);
  if (arrayIncludes(SHELL_KEYWORDS, token) || regExpExec(SHELL_ASSIGNMENT, token) !== null) {
    return index + 1;
  }
  if (base === SHELL_SUDO) return skipFlaggedWrapper(tokens, index, SUDO_ARG_FLAGS, true);
  if (base === SHELL_ENV) return skipFlaggedWrapper(tokens, index, ENV_ARG_FLAGS, true);
  if (base === SHELL_XARGS) return skipFlaggedWrapper(tokens, index, XARGS_ARG_FLAGS, false);
  if (base === SHELL_TIMEOUT) return skipTimeoutWrapper(tokens, index);
  if (base === SHELL_COMMAND) return skipCommandWrapper(tokens, index);
  return NO_TOKEN;
}

function commandWordOf(segment) {
  const tokens = tokenizeShellSegment(segment);
  let index = 0;
  while (index < tokens.length) {
    if (stringStartsWith(tokens[index], LESS_THAN) || stringEndsWith(tokens[index], LESS_THAN)) {
      return null;
    }
    const next = advanceWrapperToken(tokens, index);
    if (next === NO_TOKEN) return tokens[index].length > 0 ? tokens[index] : null;
    index = next;
  }
  return null;
}

/**
 * Every command word executed in POSIX shell / bash text, with its 1-based line
 * number.
 * @param {string} text
 * @return {Array<{word: string, line: number}>}
 */
export function shellCommandWords(text) {
  const words = [];
  for (const entry of nonHeredocLines(text)) {
    for (const segment of splitShellSegments(entry.text)) {
      const word = commandWordOf(segment);
      if (word !== null) arrayPush(words, {word, line: entry.line});
    }
  }
  return words;
}

export function shellTextFromExpression(expr, bound) {
  const trimmed = stringTrim(expr);
  if (regExpExec(IDENTIFIER_EXACT, trimmed) !== null && bound.values.has(trimmed)) {
    return shellTextFromExpression(bound.values.get(trimmed), bound);
  }
  const simple = unquotedLiteral(trimmed);
  if (simple !== null) return simple;
  if (trimmed.length >= MIN_QUOTED_LENGTH &&
      trimmed[0] === BACKTICK && trimmed[trimmed.length - 1] === BACKTICK) {
    return templateStaticText(trimmed);
  }
  const chunks = [...stringMatchAll(trimmed, QUOTED_OR_TEMPLATE_CHUNK)];
  if (chunks.length === 0) return null;
  return arrayJoin(arrayMap(chunks, (chunk) => (chunk[0][0] === BACKTICK ?
    templateStaticText(chunk[0]) : (chunk[1] ?? chunk[2]))), EMPTY);
}

export function shellTextRequirements(text) {
  const found = new Set();
  for (const entry of shellCommandWords(text)) {
    const requirement = REQUIREMENT_PROGRAMS[path.posix.basename(entry.word)];
    if (requirement !== undefined) found.add(requirement);
  }
  return [...found];
}

export function isShellProgram(expr) {
  const program = unquotedLiteral(expr);
  return program !== null &&
    arrayIncludes(REQUIREMENT_SHELL_PROGRAMS, path.posix.basename(program));
}

function normalizeShellPath(from, raw) {
  const candidate = stringStartsWith(raw, RELATIVE_PREFIX) ?
    path.posix.normalize(path.posix.join(path.posix.dirname(from), raw)) : raw;
  return sourceRootOf(candidate) ? candidate : null;
}

export function shellScriptsInText(text, from) {
  const scripts = [];
  for (const match of stringMatchAll(text, EXECUTED_SHELL_SCRIPT)) {
    const normalized = normalizeShellPath(from, match[2]);
    if (normalized !== null) arrayPush(scripts, normalized);
  }
  return scripts;
}

function executedShellScripts(call, bound, executable, modulePath) {
  const direct = shellScriptsInText(call, modulePath);
  const viaVars = arrayMap(stringMatch(call, IDENTIFIER) ?? [], (name) =>
    bound.shellScripts.get(name) ?? null);
  return arrayFilter([...direct, ...viaVars], (entry) => entry !== null && executable.has(entry));
}

function shellCommandArg(call) {
  const args = argumentExpressions(call);
  if (args.length < MIN_QUOTED_LENGTH) return null;
  const argv = stringTrim(args[1]);
  if (argv[0] !== OPEN_BRACKET) return null;
  const elements = argumentExpressions(bracketedAt(argv, 1));
  for (let index = 0; index + 1 < elements.length; index += 1) {
    const flag = unquotedLiteral(elements[index]);
    if (flag !== null && regExpExec(SHELL_C_FLAG, flag) !== null) return elements[index + 1];
  }
  return null;
}

export function shellProgramNeeds(call, bound, executable, modulePath) {
  const executes = executedShellScripts(call, bound, executable, modulePath);
  const commandExpr = shellCommandArg(call);
  const text = commandExpr === null ? null : shellTextFromExpression(commandExpr, bound);
  return {executes, requirements: text === null ? [] : shellTextRequirements(text)};
}

function shellWrapperParamIndex(match, code, bound, params) {
  const start = match.index + match[0].length;
  const first = stringTrim(expressionAt(code, start));
  const resolved = bound.values.get(first) ?? first;
  if (isShellProgram(resolved)) {
    const commandArg = shellCommandArg(bracketedAt(code, start));
    return commandArg === null ? NO_TOKEN : arrayIndexOf(params, stringTrim(commandArg));
  }
  return arrayIncludes(REQUIREMENT_SHELL_SPAWNS, match[2]) ?
    arrayIndexOf(params, first) : NO_TOKEN;
}

function findLocalWrappers({code, shape}, bound) {
  const wrappers = new Map();
  for (const statement of topLevelStatements(shape)) {
    const declared = declaredNames(statement.text);
    const params = functionParameters(statement.text);
    if (declared.names.length !== 1 || params.length === 0) continue;
    for (const match of stringMatchAll(statement.text, REQUIREMENT_SPAWN_CALL_PATTERN)) {
      if (match[1] === RELATIVE_PREFIX && match[2] === REQUIREMENT_MEMBER_EXEC) continue;
      const paramIndex = shellWrapperParamIndex(
        {index: statement.start + match.index, 0: match[0], 2: match[2]}, code, bound, params);
      if (paramIndex >= 0) {
        wrappers.set(declared.names[0], paramIndex);
        break;
      }
    }
  }
  return wrappers;
}

function isDeclarationHeader(shape, index) {
  const before = stringSlice(shape, Math.max(0, index - DECLARATION_LOOKBACK), index);
  const word = regExpExec(PRECEDING_WORD, before);
  return word !== null && word[1] === FUNCTION_KEYWORD;
}

export function addWrapperSites({code, shape}, bound, add) {
  const wrappers = findLocalWrappers({code, shape}, bound);
  for (const [name, paramIndex] of wrappers) {
    const escaped = stringReplace(name, REGEXP_SPECIAL, REGEXP_ESCAPE);
    const callPattern = new RegExp(`${CALL_PREFIX}${escaped}${CALL_OPEN_SUFFIX}`, GLOBAL_UNICODE);
    for (const match of stringMatchAll(shape, callPattern)) {
      if (isDeclarationHeader(shape, match.index)) continue;
      const args = argumentExpressions(bracketedAt(code, match.index + match[0].length));
      const arg = args[paramIndex];
      const text = arg === undefined ? null : shellTextFromExpression(arg, bound);
      if (text === null) continue;
      for (const requirement of shellTextRequirements(text)) add(requirement, match.index);
    }
  }
}

export function shellScriptSites(modulePath, source) {
  const found = [];
  const seen = new Set();
  for (const entry of shellCommandWords(source)) {
    const requirement = REQUIREMENT_PROGRAMS[path.posix.basename(entry.word)];
    if (requirement === undefined || seen.has(requirement)) continue;
    seen.add(requirement);
    arrayPush(found, {requirement, offset: 0, site: `${modulePath}${SITE_SEPARATOR}${entry.line}`});
  }
  return found;
}
