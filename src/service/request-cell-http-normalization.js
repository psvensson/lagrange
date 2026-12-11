/**
 * Pure HTTP request and response wire normalization helpers for
 * RequestCellHttpAdapter.
 */

import {canonicalizeAdmittedRequestUrl} from
  '../control-plane/owners/deployment-binding-contract.js';
import {
  BODY_FORBIDDEN_STATUSES,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createRoutingFailure,
} from './request-cell-routing-contract.js';

const SET_COOKIE_HEADER = 'set-cookie';
const CONNECTION_HEADER = 'connection';
const REQUEST_CELL_URL_ORIGIN = 'http://request-cell.local';
const FETCH_HANDLER_ID = 'fetch';
const GET_METHOD = 'GET';
const HEAD_METHOD = 'HEAD';
const UTF8_ENCODING = 'utf8';
const BASE64_ENCODING = 'base64';
const HEADER_TOKEN_DELIMITER = ',';
const BODY_BYTES_PROPERTY = 'bodyBytes';
const DEFAULT_MAX_REQUEST_INPUT_BYTES = 1048576;
const HTTP_STATUS_BAD_REQUEST = 400;
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413;
const INVALID_JSON_BODY_MESSAGE = 'Request body must be a valid JSON object';
const NON_OBJECT_JSON_BODY_MESSAGE = 'Request body must be a JSON object';
const REQUEST_BODY_TOO_LARGE_MESSAGE =
  'Request body exceeds the configured input byte limit';
const FORWARDED_REQUEST_HEADERS = Object.freeze(['accept', 'content-type']);
const FORBIDDEN_HOP_HEADERS = Object.freeze([
  'connection', 'content-length', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const HOP_BY_HOP_REQUEST_HEADERS = Object.freeze(new Set(FORBIDDEN_HOP_HEADERS));
const CONSUMED_INGRESS_CREDENTIAL_HEADERS = Object.freeze(new Set([
  'authorization', 'x-lagrange-token',
]));
const COMPONENT_FORBIDDEN_RESPONSE_HEADERS = new Set(FORBIDDEN_HOP_HEADERS);
const FORBIDDEN_AUTHORITY_HEADERS = Object.freeze([
  'x-binding-version-id', 'x-principal', 'x-replica-id',
  'x-service-id', 'x-target-node-id', 'x-tenant-id',
]);

const stringToLowerCase = Function.call.bind(String.prototype.toLowerCase);
const stringTrim = Function.call.bind(String.prototype.trim);
const stringSplit = Function.call.bind(String.prototype.split);
const stringLocaleCompare = Function.call.bind(String.prototype.localeCompare);
const arraySort = Function.call.bind(Array.prototype.sort);

function requestPath(request) {
  return new URL(request.url, REQUEST_CELL_URL_ORIGIN).pathname;
}

function normalizedRequestHeaders(headers = {}) {
  const selected = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    if (typeof headers[name] === 'string') selected[name] = headers[name];
  }
  return selected;
}

function parseConnectionHeaderTokens(headers = {}) {
  const excluded = new Set();
  for (const [key, rawValue] of Object.entries(headers)) {
    if (stringToLowerCase(key) !== CONNECTION_HEADER || !rawValue) continue;
    const text = Array.isArray(rawValue) ?
      rawValue.join(HEADER_TOKEN_DELIMITER) : String(rawValue);
    for (const token of stringSplit(text, HEADER_TOKEN_DELIMITER)) {
      const normalized = stringToLowerCase(stringTrim(token));
      if (normalized.length > 0) excluded.add(normalized);
    }
  }
  return excluded;
}

function isFilteredRequestHeader(lowerName, connectionTokens) {
  return HOP_BY_HOP_REQUEST_HEADERS.has(lowerName) ||
    CONSUMED_INGRESS_CREDENTIAL_HEADERS.has(lowerName) ||
    connectionTokens.has(lowerName);
}

function appendNormalizedHeaderEntries(entries, lowerName, rawValue) {
  if (rawValue === undefined || rawValue === null) return;
  if (Array.isArray(rawValue)) {
    for (const item of rawValue) {
      if (item !== undefined && item !== null) {
        entries.push(Object.freeze([lowerName, String(item)]));
      }
    }
    return;
  }
  entries.push(Object.freeze([lowerName, String(rawValue)]));
}

function normalizeFetchRequestHeaders(headers = {}) {
  const connectionTokens = parseConnectionHeaderTokens(headers);
  const sortedKeys = arraySort(Object.keys(headers), (a, b) =>
    stringLocaleCompare(stringToLowerCase(a), stringToLowerCase(b)));
  const entries = [];
  for (const key of sortedKeys) {
    const lowerName = stringToLowerCase(key);
    if (!isFilteredRequestHeader(lowerName, connectionTokens)) {
      appendNormalizedHeaderEntries(entries, lowerName, headers[key]);
    }
  }
  return Object.freeze(entries);
}

function resolveRawRequestBodyBytes(request, method) {
  if (method === GET_METHOD || method === HEAD_METHOD) return null;
  const rawBody = request.rawBody !== undefined ? request.rawBody : request.body;
  if (rawBody === undefined || rawBody === null) return null;
  if (Buffer.isBuffer(rawBody) || rawBody instanceof Uint8Array) {
    return Buffer.from(rawBody);
  }
  if (typeof rawBody === 'string') return Buffer.from(rawBody, UTF8_ENCODING);
  return Buffer.from(JSON.stringify(rawBody), UTF8_ENCODING);
}

function resolveAdmittedFetchUrl(request, route) {
  if (typeof route?.admittedUrl === 'string') return route.admittedUrl;
  try {
    return canonicalizeAdmittedRequestUrl({
      headers: request.headers, url: request.url,
    }).url;
  } catch (cause) {
    throw createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.INVALID_REQUEST,
      cause.message,
      {cause, httpStatus: HTTP_STATUS_BAD_REQUEST},
    );
  }
}

function normalizeFetchHttpRequest(
  request, method, path, route, maxInputBytes = DEFAULT_MAX_REQUEST_INPUT_BYTES,
) {
  const bodyBytes = resolveRawRequestBodyBytes(request, method);
  if (bodyBytes && bodyBytes.byteLength > maxInputBytes) {
    throw createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.BUDGET_EXHAUSTED,
      REQUEST_BODY_TOO_LARGE_MESSAGE,
      {httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE},
    );
  }
  const url = resolveAdmittedFetchUrl(request, route);
  return Object.freeze({
    body: bodyBytes ? bodyBytes.toString(UTF8_ENCODING) : null,
    bodyBase64: bodyBytes ? bodyBytes.toString(BASE64_ENCODING) : null,
    headers: normalizeFetchRequestHeaders(request.headers),
    method, path, url,
  });
}

function isFetchMountRoute(route) {
  return route?.handlerId === FETCH_HANDLER_ID ||
    typeof route?.mountPath === 'string';
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeHttpRequestBody(rawBody) {
  if (rawBody === undefined || rawBody === null) return null;
  if (typeof rawBody === 'string') {
    if (stringTrim(rawBody).length === 0) return null;
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch (cause) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.INVALID_REQUEST,
        INVALID_JSON_BODY_MESSAGE,
        {cause, httpStatus: HTTP_STATUS_BAD_REQUEST},
      );
    }
    if (!isPlainObject(parsed)) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.INVALID_REQUEST,
        NON_OBJECT_JSON_BODY_MESSAGE,
        {httpStatus: HTTP_STATUS_BAD_REQUEST},
      );
    }
    return parsed;
  }
  if (isPlainObject(rawBody)) return rawBody;
  throw createRoutingFailure(
    REQUEST_CELL_ROUTE_ERROR_CODE.INVALID_REQUEST,
    NON_OBJECT_JSON_BODY_MESSAGE,
    {httpStatus: HTTP_STATUS_BAD_REQUEST},
  );
}

function normalizeHttpRequest(request, method, path) {
  const body = normalizeHttpRequestBody(request.body);
  return Object.freeze({
    body: body ? Object.freeze({...body}) : null,
    headers: Object.freeze(normalizedRequestHeaders(request.headers)),
    method, path, query: Object.freeze({...request.query}),
  });
}

function rejectAuthorityHeaders(headers = {}) {
  const entries = Object.entries(headers);
  for (const name of FORBIDDEN_AUTHORITY_HEADERS) {
    for (const [key, value] of entries) {
      if (stringToLowerCase(key) === name && value !== undefined) {
        throw createRoutingFailure(
          REQUEST_CELL_ROUTE_ERROR_CODE.AUTHORITY_FIELD_REJECTED,
          `Client authority header is forbidden: ${name}`,
        );
      }
    }
  }
}

function applyResponseMethodAndStatusRules(response, method) {
  if (method !== HEAD_METHOD && !BODY_FORBIDDEN_STATUSES.has(response.status)) {
    return response;
  }
  const stripped = {body: '', headers: response.headers, status: response.status};
  if (response.bodyBase64 !== undefined) stripped.bodyBase64 = '';
  Object.defineProperty(stripped, BODY_BYTES_PROPERTY, {
    configurable: false, enumerable: false, value: Buffer.alloc(0), writable: false,
  });
  return Object.freeze(stripped);
}

function applyResponseHeadersToReply(headers, reply) {
  const setCookieValues = [];
  for (const [name, value] of headers) {
    const lower = stringToLowerCase(name);
    if (COMPONENT_FORBIDDEN_RESPONSE_HEADERS.has(lower)) continue;
    if (lower === SET_COOKIE_HEADER) {
      setCookieValues.push(value);
      continue;
    }
    reply.header(name, value);
  }
  if (setCookieValues.length === 1) {
    reply.header(SET_COOKIE_HEADER, setCookieValues[0]);
  } else if (setCookieValues.length > 1) {
    reply.header(SET_COOKIE_HEADER, setCookieValues);
  }
}

function selectReplyBodyPayload(response) {
  const bytes = response.bodyBytes;
  if (Buffer.isBuffer(bytes) &&
      Buffer.from(response.body, UTF8_ENCODING).compare(bytes) !== 0) {
    return bytes;
  }
  return response.body;
}

export {
  DEFAULT_MAX_REQUEST_INPUT_BYTES,
  applyResponseHeadersToReply,
  applyResponseMethodAndStatusRules,
  isFetchMountRoute,
  normalizeFetchHttpRequest,
  normalizeHttpRequest,
  rejectAuthorityHeaders,
  requestPath,
  selectReplyBodyPayload,
};
