#!/usr/bin/env node
// Derive integration inputs from the index that Git will commit. Files ignored
// by Git, empty source directories and partially staged files are invisible in
// this checkout, exactly as they are for a fresh consumer of the commit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {execGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH} from './checks/impact-proof-cone-constants.js';
import {PRIMARY_CLASS_MANIFEST_PATH} from './checks/test-primary-classification-constants.js';
import {RESOURCE_CLASS_MANIFEST_PATH} from './checks/test-resource-classification-constants.js';
import {SUBSYSTEM_MANIFEST_PATH} from './checks/test-subsystem-classification-constants.js';

import {INERT_PATH_RULES} from './checks/change-selection-constants.js';
import {OWNER_DEBT_IMPORT_GRAPH_INPUT_DIRECTORIES} from './global-owner-debt-inventory/constants.js';

const STAGED = Object.freeze(['diff', '--cached', '--no-renames', '--name-only', '-z']);
const SELECTION = '--needs-staged-refresh';
const CLI_START = 2;
const USAGE = 'usage: generate-integration-metadata.js [--needs-staged-refresh]';
const NUL = '\0';
const PATH_SEPARATOR = '/';
const PREFIXES = OWNER_DEBT_IMPORT_GRAPH_INPUT_DIRECTORIES.map((dir) => dir + PATH_SEPARATOR);
const MODULE_SOURCE = /\.(?:[cm]?js|json|wasm|node)$/u;
const REQUIRED = '1';
const INERT = '0';

export function requiresInventoryRefresh(paths) {
  if (!paths?.length) return true;
  return paths.some((file) => PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    MODULE_SOURCE.test(file) || !INERT_PATH_RULES.some((rule) => rule.test(file)));
}

const GENERATED = Object.freeze([PRIMARY_CLASS_MANIFEST_PATH, RESOURCE_CLASS_MANIFEST_PATH,
  SUBSYSTEM_MANIFEST_PATH, IMPORT_GRAPH_SEAL_PATH, ':(glob)src/**/INDEX.md']);
const GIT_TREE = Object.freeze(['write-tree']);
const GENERATORS = Object.freeze(['test:metadata:refresh', 'generate:source-owner-index']);
const DEPS = 'node_modules';
const NPM = 'npm';
const UTF8 = 'utf8';
const TEMP_PREFIX = 'lagrange-integration-metadata-';
const OBJECT_DIRECTORY = Object.freeze(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
const ALTERNATES = '.git/objects/info/alternates';
const INDEX_CHANGED = 'The staged candidate changed during metadata generation';

const PRIVATE_REPOSITORY = Object.freeze(['init', '--quiet', '--template=']);
// An installed clean/smudge filter, template hook, global ignore or attribute
// rule belongs to the calling account. None describes the committed tree.
const PRIVATE_GIT = Object.freeze({GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_PARAMETERS: '', GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: os.devNull,
  GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: os.devNull,
  GIT_CONFIG_KEY_2: 'core.excludesFile', GIT_CONFIG_VALUE_2: os.devNull});
const HEAD_ARGUMENTS = Object.freeze(['rev-parse', 'HEAD']);
const PIN_HEAD = Object.freeze(['update-ref', 'HEAD']);
const CHECKOUT_TREE = Object.freeze(['read-tree', '--reset', '-u']);
const STAGE_GENERATED = Object.freeze(['add', '-A', '--', ...GENERATED]);
const PATCH_FROM_TREE = Object.freeze(['diff', '--cached', '--binary', '--full-index']);
const APPLY_GENERATED = Object.freeze(['apply', '--index', '--whitespace=nowarn', '-']);
const PATHS = '--';
const DIRECTORY_LINK = 'junction';
const GENERATE = Object.freeze(['run', '-s']);
const INHERIT = 'inherit';

function generateFromIndex(root) {
  // The hook can supply a private GIT_INDEX_FILE. Preserve it for all calls
  // against the candidate and strip it from all calls against the clone.
  const command = (args, options = {}) => execGit(args, {cwd: root, ...options});
  const tree = command(GIT_TREE, {encoding: UTF8}).trim();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const clean = {cwd: scratch, env: {...gitProcessEnvironment(), ...PRIVATE_GIT}};
  try {
    // A private object alternate also sees newly staged, unreachable blobs in
    // a shallow checkout. It writes no refs, configuration or index into root.
    execGit(PRIVATE_REPOSITORY, clean);
    fs.writeFileSync(path.join(scratch, ALTERNATES), command(OBJECT_DIRECTORY));
    execGit([...PIN_HEAD, command(HEAD_ARGUMENTS, {encoding: UTF8}).trim()], clean);
    execGit([...CHECKOUT_TREE, tree], clean);
    const modules = fs.realpathSync(path.join(root, DEPS));
    fs.symlinkSync(modules, path.join(scratch, DEPS), DIRECTORY_LINK);
    for (const script of GENERATORS) {
      execFileSync(NPM, [...GENERATE, script], {...clean, stdio: INHERIT});
    }
    execGit(STAGE_GENERATED, clean);
    const target = execGit(GIT_TREE, {...clean, encoding: UTF8}).trim();
    const patch = execGit([...PATCH_FROM_TREE, tree, PATHS, ...GENERATED], clean);
    if (command(GIT_TREE, {encoding: UTF8}).trim() !== tree) throw new Error(INDEX_CHANGED);
    if (patch.length) command(APPLY_GENERATED, {input: patch});
    if (command(GIT_TREE, {encoding: UTF8}).trim() !== target) throw new Error(INDEX_CHANGED);
    const graph = path.join(root, IMPORT_GRAPH_PATH);
    fs.mkdirSync(path.dirname(graph), {recursive: true});
    fs.copyFileSync(path.join(scratch, IMPORT_GRAPH_PATH), graph);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(CLI_START);
  if (!args.length) {
    generateFromIndex(process.cwd());
  } else if (args.length === 1 && args[0] === SELECTION) {
    const paths = execGit(STAGED, {encoding: UTF8}).split(NUL).filter(Boolean);
    process.stdout.write(requiresInventoryRefresh(paths) ? REQUIRED : INERT);
  } else {
    throw new Error(USAGE);
  }
}
