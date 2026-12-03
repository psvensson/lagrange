#!/usr/bin/env node
// release-proof-identity: what a release proof is a proof OF. A full release
// proof exercises the shipped logic; it does not care which version string
// that logic will carry or what the changelog says about it. The identity is
// therefore the tracked tree minus what cannot change behaviour - Solver
// records (solve/), publication receipts (data/releases/), the changelog -
// with the release version string masked in the version authorities, so a
// version bump alone keeps the identity and the receipt that proved rc.N
// proves the same tree tagged as the release. Any other byte changes it.
//
//   node scripts/release-proof-identity.js          print the identity record
//
// The hash form is owned by src/diagnostics/source-fingerprint.js.

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  SOURCE_FINGERPRINT_ALGORITHM,
  computeContentRecordsFingerprint,
} from '../src/diagnostics/source-fingerprint.js';
import {execGit} from './checks/git-invocation.js';

const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringSplit = Function.call.bind(String.prototype.split);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arraySome = Function.call.bind(Array.prototype.some);
const arrayIsArray = Array.isArray;
const jsonParse = JSON.parse.bind(JSON);
const jsonStringify = JSON.stringify.bind(JSON);
const objectHasOwn = Object.hasOwn;

const RELEASE_PROOF_IDENTITY_ALGORITHM =
  `release-proof-identity-v2-${SOURCE_FINGERPRINT_ALGORITHM}`;
const UTF8 = 'utf8';
const NUL_SEPARATOR = '\u0000';
const GIT_DIR_FLAG = '-C';
const GIT_LS_FILES_ARGS = Object.freeze(['ls-files', '-z']);
const PACKAGE_JSON = 'package.json';
const PACKAGE_LOCK_JSON = 'package-lock.json';
const CHART_YAML = 'charts/lagrange-node/Chart.yaml';
const CLI_CONSTANTS_JS = 'src/cli/cli-constants.js';
const ENTRYPOINT_CONSTANTS_JS = 'src/constants/entrypoint.js';
const VERSION_FIELD = 'version';
const PACKAGES_FIELD = 'packages';
const ROOT_PACKAGE_KEY = '';
const CLI_VERSION_CONSTANT = 'CLI_VERSION';
const ENTRYPOINT_VERSION_CONSTANT = 'ENTRYPOINT_VERSION';
const REGEXP_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/gu;
const REGEXP_ESCAPE_REPLACEMENT = '\\$&';
const MASK_REGEX_FLAGS = 'gmu';
const VERSION_PLACEHOLDER = '<release-version>';
// Paths whose content never reaches the shipped logic.
const EXCLUDED_PREFIXES = Object.freeze(['solve/', 'data/releases/']);
const EXCLUDED_FILES = Object.freeze(['CHANGELOG.md']);
// The version authorities release:preflight keeps in agreement; the release
// version string is masked in exactly these files and nowhere else.
const VERSION_AUTHORITIES = Object.freeze([
  PACKAGE_JSON,
  PACKAGE_LOCK_JSON,
  CHART_YAML,
  CLI_CONSTANTS_JS,
  ENTRYPOINT_CONSTANTS_JS,
]);

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

function parseJsonRecord(text) {
  try {
    const parsed = jsonParse(text);
    return isPlainRecord(parsed) ? {ok: true, value: parsed} : {ok: false, value: null};
  } catch (error) {
    return {ok: false, value: null, detail: error.message};
  }
}

function escapeRegExp(value) {
  return stringReplace(value, REGEXP_SPECIAL_CHARS, REGEXP_ESCAPE_REPLACEMENT);
}

// Mask ONLY the package's own top-level version field so third-party
// dependency versions that happen to equal the release version stay untouched.
// Malformed JSON or non-object manifests are left unmasked (fail-closed bytes).
function maskPackageJson(text, version) {
  const result = parseJsonRecord(text);
  if (!result.ok) return text;
  const parsed = result.value;
  if (objectHasOwn(parsed, VERSION_FIELD) && parsed[VERSION_FIELD] === version) {
    parsed[VERSION_FIELD] = VERSION_PLACEHOLDER;
  }
  return jsonStringify(parsed);
}

// Mask ONLY the root package's own top-level version and packages[""].version
// so third-party dependency versions and resolved URLs stay untouched.
// Malformed JSON or non-object manifests are left unmasked (fail-closed bytes).
function maskPackageLockJson(text, version) {
  const result = parseJsonRecord(text);
  if (!result.ok) return text;
  const parsed = result.value;
  if (objectHasOwn(parsed, VERSION_FIELD) && parsed[VERSION_FIELD] === version) {
    parsed[VERSION_FIELD] = VERSION_PLACEHOLDER;
  }
  const packages = objectHasOwn(parsed, PACKAGES_FIELD) ? parsed[PACKAGES_FIELD] : null;
  if (isPlainRecord(packages) && objectHasOwn(packages, ROOT_PACKAGE_KEY)) {
    const rootPackage = packages[ROOT_PACKAGE_KEY];
    if (isPlainRecord(rootPackage) && objectHasOwn(rootPackage, VERSION_FIELD) &&
        rootPackage[VERSION_FIELD] === version) {
      rootPackage[VERSION_FIELD] = VERSION_PLACEHOLDER;
    }
  }
  return jsonStringify(parsed);
}

function maskChartYaml(text, version) {
  const escaped = escapeRegExp(version);
  const pattern = new RegExp(
    `^((?:version|appVersion):[ \\t]*)(["']?)${escaped}\\2([ \\t]*\\r?)$`,
    MASK_REGEX_FLAGS,
  );
  return stringReplace(text, pattern, `$1$2${VERSION_PLACEHOLDER}$2$3`);
}

function maskJsVersionConstant(text, constantName, version) {
  const escaped = escapeRegExp(version);
  const pattern = new RegExp(
    `^((?:export\\s+)?const\\s+${constantName}\\s*=\\s*)(['"])${escaped}\\2(;[ \\t]*\\r?)$`,
    MASK_REGEX_FLAGS,
  );
  return stringReplace(text, pattern, `$1$2${VERSION_PLACEHOLDER}$2$3`);
}

const VERSION_AUTHORITY_MASKERS = Object.freeze({
  [PACKAGE_JSON]: maskPackageJson,
  [PACKAGE_LOCK_JSON]: maskPackageLockJson,
  [CHART_YAML]: maskChartYaml,
  [CLI_CONSTANTS_JS]: (text, version) =>
    maskJsVersionConstant(text, CLI_VERSION_CONSTANT, version),
  [ENTRYPOINT_CONSTANTS_JS]: (text, version) =>
    maskJsVersionConstant(text, ENTRYPOINT_VERSION_CONSTANT, version),
});

function listIdentityFiles(root) {
  const stdout = execGit([GIT_DIR_FLAG, root, ...GIT_LS_FILES_ARGS], {encoding: UTF8});
  return arrayFilter(stringSplit(stdout, NUL_SEPARATOR), (relativePath) =>
    relativePath.length > 0 &&
    !arraySome(EXCLUDED_PREFIXES, (prefix) => stringStartsWith(relativePath, prefix)) &&
    !arrayIncludes(EXCLUDED_FILES, relativePath));
}

function readReleaseVersion(root) {
  const packagePath = path.join(root, PACKAGE_JSON);
  if (!fs.existsSync(packagePath)) return null;
  const parsed = parseJsonRecord(fs.readFileSync(packagePath, UTF8));
  if (!parsed.ok) return null;
  const version = parsed.value[VERSION_FIELD];
  return typeof version === 'string' && version.length > 0 ? version : null;
}

function readRecordContent(root, relativePath, version) {
  const absolute = path.join(root, relativePath);
  const stats = fs.lstatSync(absolute);
  if (stats.isSymbolicLink()) return Buffer.from(fs.readlinkSync(absolute), UTF8);
  const content = fs.readFileSync(absolute);
  if (version === null || !objectHasOwn(VERSION_AUTHORITY_MASKERS, relativePath)) {
    return content;
  }
  const mask = VERSION_AUTHORITY_MASKERS[relativePath];
  return Buffer.from(mask(content.toString(UTF8), version), UTF8);
}

/**
 * The release proof identity of the tree checked out at root.
 * @param {string} root repository root (working tree)
 * @return {{algorithm: string, digest: string, fileCount: number,
 *   releaseVersion: string|null, maskedFiles: string[]}}
 */
function computeReleaseProofIdentity(root) {
  const version = readReleaseVersion(root);
  const files = listIdentityFiles(root);
  const records = arrayMap(files, (relativePath) => ({
    relativePath,
    content: readRecordContent(root, relativePath, version),
  }));
  return Object.freeze({
    algorithm: RELEASE_PROOF_IDENTITY_ALGORITHM,
    digest: computeContentRecordsFingerprint(records),
    fileCount: files.length,
    releaseVersion: version,
    maskedFiles: arrayFilter(VERSION_AUTHORITIES, (candidate) =>
      arrayIncludes(files, candidate)),
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(
    `${JSON.stringify(computeReleaseProofIdentity(process.cwd()), null, 2)}\n`);
}

export {
  RELEASE_PROOF_IDENTITY_ALGORITHM,
  VERSION_AUTHORITIES,
  computeReleaseProofIdentity,
};
