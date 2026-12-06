// How the requirement derivation (test-resource-classification-requirements.js)
// reads one module's source. Lexical only, it knows no requirement: the source
// with comments blanked, and with the bodies of string, template and regular-
// expression literals blanked too, every offset and newline kept; lexical
// failure flags (unterminated comment, string or template); one expression,
// argument list or bracketed span from an offset; the top-level statements,
// their declared names and function parameters; the line of an offset.

import {REQUIREMENT_DEFAULT_EXPORT} from './test-resource-classification-constants.js';

// Captured at module load so a poisoned prototype cannot reroute the census.
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const arrayPop = Function.call.bind(Array.prototype.pop);
const regExpExec = Function.call.bind(RegExp.prototype.exec);

const NEWLINE = '\n';
const SPACE = ' ';
const EMPTY = '';
const NOT_A_NEWLINE = /[^\n]/gu;
const HASHBANG = '#!';
const SINGLE_QUOTE = '\'';
const DOUBLE_QUOTE = '"';
const BACKTICK = '`';
const BACKSLASH = '\\';
const SLASH = '/';
const STAR = '*';
const DOLLAR = '$';
const OPEN_BRACE = '{';
const CLOSE_BRACE = '}';
const SEMICOLON = ';';
const COMMA = ',';
const OPENERS = '([{';
const CLOSERS = ')]}';
const CLASS_OPEN = '[';
const CLASS_CLOSE = ']';
// A `/` after one of these starts a regular expression, not a division.
const REGEX_AFTER = '(,=:[!&|?{};+-*%<>~^';
const REGEX_AFTER_WORD =
  /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)\s*$/u;
const EXPRESSION_LIMIT = 4000;
const HEAD_WINDOW = 80;
const BEFORE_WINDOW = -12;
const NO_TOKEN = -1;
const MIN_QUOTED_LENGTH = 2;
const COMMENT_CLOSE_LENGTH = 2;
const TEMPLATE_PLACEHOLDER = ' __expr__ ';
const ORDINARY_RUN = /[^/'"`{}]+/uy;
const IDENTIFIER_EXACT = /^[A-Za-z_$][\w$]*$/u;
const WHITESPACE = /\s+/u;
const PROPERTY_KEY_SEPARATOR = ':';
const DEFAULT_SEPARATOR = '=';
const DECLARATION_FUNCTION =
  /^(?<exported>export\s+)?(?<isDefault>default\s+)?(?:async\s+)?function\b\s*\*?\s*(?<name>[A-Za-z_$][\w$]*)?/u;
const DECLARATION_CLASS =
  /^(?<exported>export\s+)?(?<isDefault>default\s+)?class\b\s*(?<name>[A-Za-z_$][\w$]*)?/u;
const DECLARATION_VARIABLE = /^(export\s+)?(?:const|let|var)\s+/u;
const DECLARATION_EXPORT_DEFAULT = /^export\s+default\b/u;
const DECLARATOR = /(?:^|,)\s*([A-Za-z_$][\w$]*)\s*=/gu;
const FUNCTION_PARAMS_HEAD =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\(/u;
const ARROW_PARAMS_HEAD =
  /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?\(/u;
const ARROW_SINGLE_PARAM =
  /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/u;
const STATEMENT_BLOCK = 'block';
const STATEMENT_PLAIN = 'plain';
const DECLARATION_START =
  /^\s*(?:export\b|import\b|(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/u;

const blank = (text) => stringReplace(text, NOT_A_NEWLINE, SPACE);

function emit(scan, codeText, shapeText) {
  arrayPush(scan.code, codeText);
  arrayPush(scan.shape, shapeText);
}

function recordError(scan, offset) {
  if (!scan.unparseable) {
    scan.unparseable = true;
    scan.errorOffset = offset;
  }
}

function commentEnd(source, index) {
  if (source[index] !== SLASH) return null;
  if (source[index + 1] === SLASH) {
    const end = stringIndexOf(source, NEWLINE, index);
    return {index: end < 0 ? source.length : end, closed: true};
  }
  if (source[index + 1] !== STAR) return null;
  const end = stringIndexOf(source, STAR + SLASH, index + COMMENT_CLOSE_LENGTH);
  return end < 0 ?
    {index: source.length, closed: false} :
    {index: end + COMMENT_CLOSE_LENGTH, closed: true};
}

function quotedEnd(source, start, quote) {
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (character === BACKSLASH) index += 1;
    else if (character === quote) return {index: index + 1, closed: true};
    else if (character === NEWLINE) return {index: index + 1, closed: false};
  }
  return {index: source.length, closed: false};
}

function templateEnd(source, start) {
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === BACKSLASH) index += 1;
    else if (source[index] === BACKTICK) return {index: index + 1, hole: false, closed: true};
    else if (source[index] === DOLLAR && source[index + 1] === OPEN_BRACE) {
      return {index: index + COMMENT_CLOSE_LENGTH, hole: true, closed: true};
    }
  }
  return {index: source.length, hole: false, closed: false};
}

function flagsEnd(source, start) {
  let end = start;
  while (end < source.length && regExpExec(IDENTIFIER_EXACT, source[end]) !== null) end += 1;
  return end;
}

function regexEnd(source, start) {
  let inClass = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (character === BACKSLASH) index += 1;
    else if (character === NEWLINE) return {index, closed: true};
    else if (character === CLASS_OPEN) inClass = true;
    else if (character === CLASS_CLOSE) inClass = false;
    else if (character === SLASH && !inClass) {
      return {index: flagsEnd(source, index + 1), closed: true};
    }
  }
  return {index: source.length, closed: true};
}

function closesHole(scan, character) {
  return character === CLOSE_BRACE && scan.templates.length > 0 &&
    scan.templates[scan.templates.length - 1] === 0;
}

function regexMayStart(scan) {
  return scan.last === EMPTY || stringIncludes(REGEX_AFTER, scan.last) ||
    regExpExec(REGEX_AFTER_WORD, scan.before) !== null;
}

function literalEnd(scan, index) {
  const {source} = scan;
  const character = source[index];
  if (character === SINGLE_QUOTE || character === DOUBLE_QUOTE) {
    scan.last = character;
    return quotedEnd(source, index, character);
  }
  if (character === BACKTICK || closesHole(scan, character)) {
    if (character === CLOSE_BRACE) arrayPop(scan.templates);
    const stop = templateEnd(source, index + 1);
    if (stop.hole) arrayPush(scan.templates, 0);
    scan.last = stop.hole ? OPEN_BRACE : BACKTICK;
    return {index: stop.index, closed: stop.closed};
  }
  if (character === SLASH && regexMayStart(scan)) {
    scan.last = SLASH;
    return regexEnd(source, index);
  }
  return null;
}

function ordinaryEnd(scan, index) {
  const {source, templates} = scan;
  const character = source[index];
  if (templates.length > 0 && character === OPEN_BRACE) templates[templates.length - 1] += 1;
  if (templates.length > 0 && character === CLOSE_BRACE) templates[templates.length - 1] -= 1;
  ORDINARY_RUN.lastIndex = index + 1;
  const run = regExpExec(ORDINARY_RUN, source);
  const stop = run === null ? index + 1 : index + 1 + run[0].length;
  const text = stringSlice(source, index, stop);
  const trimmed = stringTrim(text);
  if (trimmed.length > 0) scan.last = trimmed[trimmed.length - 1];
  scan.before = stringSlice(scan.before + text, BEFORE_WINDOW);
  return stop;
}

function blankLiteralShape(source, index, literalIndex, text) {
  if (text.length < MIN_QUOTED_LENGTH) return blank(text);
  return source[index] + blank(stringSlice(text, 1, -1)) + source[literalIndex - 1];
}

function scanToken(scan, index) {
  const {source} = scan;
  const comment = commentEnd(source, index);
  if (comment !== null) {
    if (!comment.closed) recordError(scan, index);
    const text = blank(stringSlice(source, index, comment.index));
    emit(scan, text, text);
    scan.before = EMPTY;
    return comment.index;
  }
  const literal = literalEnd(scan, index);
  if (literal !== null) {
    if (!literal.closed) recordError(scan, index);
    const text = stringSlice(source, index, literal.index);
    emit(scan, text, blankLiteralShape(source, index, literal.index, text));
    scan.before = EMPTY;
    return literal.index;
  }
  const stop = ordinaryEnd(scan, index);
  const text = stringSlice(source, index, stop);
  emit(scan, text, text);
  return stop;
}

/**
 * The source with comments blanked (`code`), and with the bodies of string,
 * template and regular-expression literals blanked too (`shape`); both keep
 * every offset and newline of the source. `unparseable` is true when a block
 * comment, string or template is unterminated.
 * @param {string} source
 * @return {{code: string, shape: string, unparseable: boolean, errorOffset: number}}
 */
export function scanSource(source) {
  const scan = {source, code: [], shape: [], templates: [], last: EMPTY, before: EMPTY,
    unparseable: false, errorOffset: NO_TOKEN};
  let index = 0;
  if (stringStartsWith(source, HASHBANG)) {
    const end = stringIndexOf(source, NEWLINE, 0);
    index = end < 0 ? source.length : end;
    const text = blank(stringSlice(source, 0, index));
    emit(scan, text, text);
  }
  while (index < source.length) index = scanToken(scan, index);
  if (scan.templates.length > 0) recordError(scan, source.length);
  return {code: arrayJoin(scan.code, EMPTY), shape: arrayJoin(scan.shape, EMPTY),
    unparseable: scan.unparseable, errorOffset: scan.errorOffset};
}

function isQuoteChar(character) {
  return character === SINGLE_QUOTE || character === DOUBLE_QUOTE || character === BACKTICK;
}

function isExpressionTerminator(character) {
  return character === SEMICOLON || character === NEWLINE || character === COMMA;
}

function stepExpression(cursor, character) {
  if (cursor.quote !== EMPTY) {
    if (character === BACKSLASH) return {skip: true, stop: false};
    if (character === cursor.quote) cursor.quote = EMPTY;
    return {skip: false, stop: false};
  }
  if (isQuoteChar(character)) {
    cursor.quote = character;
    return {skip: false, stop: false};
  }
  if (stringIncludes(OPENERS, character)) {
    cursor.depth += 1;
    return {skip: false, stop: false};
  }
  if (stringIncludes(CLOSERS, character)) {
    if (cursor.depth === 0) return {skip: false, stop: true};
    cursor.depth -= 1;
    return {skip: false, stop: false};
  }
  return {skip: false, stop: cursor.depth === 0 && isExpressionTerminator(character)};
}

/**
 * The text of one expression from `start`: up to a `;`, `,` or newline at its
 * own depth, or the bracket that closes around it.
 * @param {string} code
 * @param {number} start
 * @return {string}
 */
export function expressionAt(code, start) {
  const cursor = {depth: 0, quote: EMPTY};
  const limit = Math.min(code.length, start + EXPRESSION_LIMIT);
  for (let index = start; index < limit; index += 1) {
    const step = stepExpression(cursor, code[index]);
    if (step.stop) return stringSlice(code, start, index);
    if (step.skip) index += 1;
  }
  return stringSlice(code, start, limit);
}

/**
 * The text inside a bracket that opened just before `start`, to the bracket
 * that closes it.
 * @param {string} code
 * @param {number} start
 * @return {string}
 */
export function bracketedAt(code, start) {
  const cursor = {depth: 0, quote: EMPTY};
  const limit = Math.min(code.length, start + EXPRESSION_LIMIT);
  for (let index = start; index < limit; index += 1) {
    const character = code[index];
    if (cursor.quote !== EMPTY) {
      if (character === BACKSLASH) index += 1;
      else if (character === cursor.quote) cursor.quote = EMPTY;
    } else if (isQuoteChar(character)) {
      cursor.quote = character;
    } else if (stringIncludes(OPENERS, character)) {
      cursor.depth += 1;
    } else if (stringIncludes(CLOSERS, character)) {
      if (cursor.depth === 0) return stringSlice(code, start, index);
      cursor.depth -= 1;
    }
  }
  return stringSlice(code, start, limit);
}

function stepArgument(cursor, character) {
  if (cursor.quote !== EMPTY) {
    if (character === BACKSLASH) return {skip: true, split: false};
    if (character === cursor.quote) cursor.quote = EMPTY;
    return {skip: false, split: false};
  }
  if (isQuoteChar(character)) {
    cursor.quote = character;
    return {skip: false, split: false};
  }
  if (stringIncludes(OPENERS, character)) cursor.depth += 1;
  else if (stringIncludes(CLOSERS, character)) cursor.depth = Math.max(0, cursor.depth - 1);
  return {skip: false, split: cursor.depth === 0 && character === COMMA};
}

/**
 * The top-level comma-separated argument expressions inside a bracketed span.
 * @param {string} span
 * @return {string[]}
 */
export function argumentExpressions(span) {
  const args = [];
  const cursor = {depth: 0, quote: EMPTY};
  let start = 0;
  for (let index = 0; index < span.length; index += 1) {
    const step = stepArgument(cursor, span[index]);
    if (step.skip) {
      index += 1;
    } else if (step.split) {
      arrayPush(args, stringTrim(stringSlice(span, start, index)));
      start = index + 1;
    }
  }
  const tail = stringTrim(stringSlice(span, start));
  if (tail.length > 0) arrayPush(args, tail);
  return args;
}

function skipTemplateHole(raw, start) {
  let depth = 0;
  let quote = EMPTY;
  for (let index = start; index < raw.length; index += 1) {
    const character = raw[index];
    if (quote !== EMPTY) {
      if (character === BACKSLASH) index += 1;
      else if (character === quote) quote = EMPTY;
    } else if (isQuoteChar(character)) {
      quote = character;
    } else if (character === OPEN_BRACE) {
      depth += 1;
    } else if (character === CLOSE_BRACE) {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return raw.length - 1;
}

/**
 * The static text of a template literal (including its surrounding backticks),
 * with `${...}` interpolations replaced by a neutral placeholder token.
 * @param {string} raw
 * @return {string}
 */
export function templateStaticText(raw) {
  const parts = [];
  const end = raw.length - 1;
  for (let index = 1; index < end; index += 1) {
    if (raw[index] === BACKSLASH) {
      arrayPush(parts, stringSlice(raw, index, index + COMMENT_CLOSE_LENGTH));
      index += 1;
    } else if (raw[index] === DOLLAR && raw[index + 1] === OPEN_BRACE) {
      arrayPush(parts, TEMPLATE_PLACEHOLDER);
      index = skipTemplateHole(raw, index + COMMENT_CLOSE_LENGTH);
    } else {
      arrayPush(parts, raw[index]);
    }
  }
  return arrayJoin(parts, EMPTY);
}

function statementKind(shape, index) {
  const head = stringSlice(shape, index, index + HEAD_WINDOW);
  return regExpExec(DECLARATION_FUNCTION, head) !== null ||
    regExpExec(DECLARATION_CLASS, head) !== null ? STATEMENT_BLOCK : STATEMENT_PLAIN;
}

function closeStatement(cursor, shape, end) {
  const text = stringTrim(stringSlice(shape, cursor.start, end));
  if (text.length > 0) arrayPush(cursor.spans, {start: cursor.start, end, text});
  cursor.start = end;
  cursor.kind = EMPTY;
}

function startsNextDeclaration(shape, index) {
  return regExpExec(DECLARATION_START, stringSlice(shape, index, index + HEAD_WINDOW)) !== null;
}

function maybeOpenStatement(cursor, shape, index) {
  if (cursor.depth === 0 && cursor.kind === EMPTY &&
      regExpExec(WHITESPACE, shape[index]) === null) {
    cursor.kind = statementKind(shape, index);
    cursor.start = index;
  }
}

function maybeCloseOnNewline(cursor, shape, index) {
  if (cursor.depth === 0 && shape[index] === NEWLINE && cursor.kind === STATEMENT_PLAIN &&
      startsNextDeclaration(shape, index)) {
    closeStatement(cursor, shape, index);
  }
}

function advanceStatement(cursor, shape, index) {
  const character = shape[index];
  maybeOpenStatement(cursor, shape, index);
  maybeCloseOnNewline(cursor, shape, index);
  if (stringIncludes(OPENERS, character)) {
    cursor.depth += 1;
  } else if (stringIncludes(CLOSERS, character)) {
    cursor.depth = Math.max(0, cursor.depth - 1);
    if (cursor.depth === 0 && character === CLOSE_BRACE && cursor.kind === STATEMENT_BLOCK) {
      closeStatement(cursor, shape, index + 1);
    }
  } else if (cursor.depth === 0 && character === SEMICOLON) {
    closeStatement(cursor, shape, index + 1);
  }
}

/**
 * The top-level statements of a module's shape, each with its span and text.
 * @param {string} shape
 * @return {Array<{start: number, end: number, text: string}>}
 */
export function topLevelStatements(shape) {
  const cursor = {spans: [], depth: 0, start: 0, kind: EMPTY};
  for (let index = 0; index < shape.length; index += 1) advanceStatement(cursor, shape, index);
  closeStatement(cursor, shape, shape.length);
  return cursor.spans;
}

/**
 * The name a destructuring element binds (`a`, `key: a`, `a = fallback`), or
 * null when it binds no single name.
 * @param {string} part
 * @return {string|null}
 */
export function bindingName(part) {
  const name = stringTrim(stringSplit(
    arrayPop(stringSplit(part, PROPERTY_KEY_SEPARATOR)), DEFAULT_SEPARATOR)[0]);
  return regExpExec(IDENTIFIER_EXACT, name) !== null ? name : null;
}

/**
 * The names a destructuring pattern's elements bind.
 * @param {string} pattern
 * @return {string[]}
 */
export function destructuredNames(pattern) {
  return arrayFilter(arrayMap(stringSplit(pattern, COMMA), bindingName), (name) => name !== null);
}

function headDeclaration(head) {
  return {names: [head.groups.name ?? REQUIREMENT_DEFAULT_EXPORT],
    exported: head.groups.exported !== undefined, isDefault: head.groups.isDefault !== undefined};
}

/**
 * The names one top-level statement declares, and whether (and how) it
 * exports them.
 * @param {string} text
 * @return {{names: string[], exported: boolean, isDefault: boolean}}
 */
export function declaredNames(text) {
  const head = regExpExec(DECLARATION_FUNCTION, text) ?? regExpExec(DECLARATION_CLASS, text);
  if (head !== null) return headDeclaration(head);
  const variable = regExpExec(DECLARATION_VARIABLE, text);
  if (variable !== null) {
    const rest = stringSlice(text, variable[0].length);
    const names = rest[0] === OPEN_BRACE || rest[0] === CLASS_OPEN ?
      destructuredNames(expressionAt(rest, 1)) :
      arrayMap([...stringMatchAll(rest, DECLARATOR)], (match) => match[1]);
    return {names, exported: variable[1] !== undefined, isDefault: false};
  }
  if (regExpExec(DECLARATION_EXPORT_DEFAULT, text) !== null) {
    return {names: [REQUIREMENT_DEFAULT_EXPORT], exported: true, isDefault: true};
  }
  return {names: [], exported: false, isDefault: false};
}

function parameterName(param) {
  const head = stringTrim(stringSplit(param, DEFAULT_SEPARATOR)[0]);
  return regExpExec(IDENTIFIER_EXACT, head) !== null ? head : null;
}

/**
 * The simple identifier parameter names of a top-level function or arrow
 * declaration, preserving positional indices (non-simple parameters become null).
 * @param {string} text
 * @return {Array<string|null>}
 */
export function functionParameters(text) {
  const single = regExpExec(ARROW_SINGLE_PARAM, text);
  if (single !== null) return [single[1]];
  const head = regExpExec(FUNCTION_PARAMS_HEAD, text) ?? regExpExec(ARROW_PARAMS_HEAD, text);
  if (head === null) return [];
  const raw = bracketedAt(text, head[0].length);
  return arrayMap(argumentExpressions(raw), parameterName);
}

/**
 * The line (from 1) of an offset of the source.
 * @param {string} code
 * @param {number} offset
 * @return {number}
 */
export function lineAt(code, offset) {
  let line = 1;
  for (let index = stringIndexOf(code, NEWLINE); index >= 0 && index < offset;
    index = stringIndexOf(code, NEWLINE, index + 1)) {
    line += 1;
  }
  return line;
}
