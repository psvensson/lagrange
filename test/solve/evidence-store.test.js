/**
 * Evidence store (solve-v2 phase 1): an upload is recorded only after the
 * asset is downloaded again and re-hashes to the local file; a mismatch or a
 * failed listing records nothing; assets are named <quest-id>--<path under
 * solve/ with __> (the basename outside solve/).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSET_SEPARATOR, EVIDENCE_RELEASE_TAG, assetName,
  deleteSharedEvidenceAsset, sha256Of, uploadAndVerify,
} from '../../scripts/solve/evidence-store.js';

import {
  deliverPendingAdmission, reportNightlyAdmission,
} from '../../scripts/solve/nightly-admission-status.js';

function scratchFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-store-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

function fakeGh({corrupt = false, listed = true} = {}) {
  const calls = [];
  const uploaded = new Map();
  return {
    calls,
    run: (args) => {
      calls.push(args.join(' '));
      const [verb, action] = args;
      if (verb === 'release' && action === 'upload') {
        const staged = args[3];
        uploaded.set(path.basename(staged), fs.readFileSync(staged));
        return '';
      }
      if (verb === 'release' && action === 'download') {
        const name = args[args.indexOf('--pattern') + 1];
        const dir = args[args.indexOf('--dir') + 1];
        const bytes = uploaded.get(name);
        fs.writeFileSync(path.join(dir, name),
          corrupt ? Buffer.concat([bytes, Buffer.from('x')]) : bytes);
        return '';
      }
      if (verb === 'release' && action === 'view') {
        return JSON.stringify({assets: listed ?
          [...uploaded.keys()].map((name) =>
            ({name, url: `https://example.test/${name}`})) : []});
      }
      if (verb === 'release' && action === 'delete-asset') {
        uploaded.delete(args[3]);
        return '';
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
  };
}

test('a verified upload returns sha256, size, asset name and URL', () => {
  const file = scratchFile('node-logs.tar.gz', 'tar bytes');
  const gh = fakeGh();
  const record = uploadAndVerify({file, questId: 'quest-a', run: gh.run,
    root: path.dirname(file)});
  assert.equal(record.asset, `quest-a${ASSET_SEPARATOR}node-logs.tar.gz`);
  assert.equal(record.sha256,
    crypto.createHash('sha256').update('tar bytes').digest('hex'));
  assert.equal(record.bytes, 9);
  assert.equal(record.url, 'https://example.test/quest-a--node-logs.tar.gz');
  // A first upload does not clobber: overwriting what is already published is
  // a separate, operator-authorized action.
  assert.match(gh.calls[0], new RegExp(`^release upload ${EVIDENCE_RELEASE_TAG} .*quest-a--node-logs.tar.gz$`));
  assert.match(gh.calls[1], /^release download solve-evidence --pattern quest-a--node-logs.tar.gz --dir /);
  assert.equal(assetName('q', '/tmp/x/y.bin', '/tmp'), 'q--y.bin',
    'outside solve/ the basename is the original name');
  assert.equal(
    assetName('quest-a',
      'solve/changes/quest-a/live-ab/round-2/fixed-1/node-logs.tar.gz', '/r'),
    'quest-a--changes__live-ab__round-2__fixed-1__node-logs.tar.gz',
    'under solve/ the path (minus the quest directory) keeps siblings apart');
  assert.equal(
    assetName('quest-a',
      'solve/changes/quest-a/live-ab/round-2/fixed-2/node-logs.tar.gz', '/r'),
    'quest-a--changes__live-ab__round-2__fixed-2__node-logs.tar.gz');
  assert.equal(assetName('solve-v2-phase-1',
    'solve/artifacts/sha256/0f/abc.diff.gz', '/r'),
  'solve-v2-phase-1--artifacts__sha256__0f__abc.diff.gz');
  assert.equal(sha256Of(file), record.sha256);
});

test('a re-download that does not hash back refuses and records nothing', () => {
  const file = scratchFile('run-state.tar.gz', 'state');
  const gh = fakeGh({corrupt: true});
  assert.throws(() => uploadAndVerify({file, questId: 'quest-b', run: gh.run,
    root: path.dirname(file)}),
  /re-downloaded quest-b--run-state\.tar\.gz hashes to .*expected .*nothing recorded/u);
});

test('an upload the release does not list afterwards is refused', () => {
  const file = scratchFile('raw.tar.gz', 'raw');
  const gh = fakeGh({listed: false});
  assert.throws(() => uploadAndVerify({file, questId: 'quest-c', run: gh.run,
    root: path.dirname(file)}),
  /quest-c--raw\.tar\.gz not listed after upload/u);
});

test('a replacement clobbers only where the operator asked for one', () => {
  const file = scratchFile('replaced.tar.gz', 'tar bytes');
  const asked = fakeGh();
  uploadAndVerify({file, questId: 'quest-a', replace: true, run: asked.run,
    root: path.dirname(file)});
  assert.match(asked.calls[0], /--clobber$/u,
    'an authorized replacement did not clobber');

  // Something that merely looks like a request is not one, and the refusal
  // happens before the uploader is reached.
  const refused = fakeGh();
  assert.throws(() => uploadAndVerify({file, questId: 'quest-a',
    replace: 'yes', run: refused.run, root: path.dirname(file)}),
  /refused/u, 'a replacement proceeded on a signal that was not a request');
  assert.deepEqual(refused.calls, [], 'the uploader ran despite the refusal');
});

test('a deletion removes only the asset the operator named', () => {
  // Deleting something already published cannot be taken back, so an
  // authorization for one asset removes no other, and a refusal happens before
  // the remote is reached.
  const refused = fakeGh();
  assert.throws(() => deleteSharedEvidenceAsset({
    asset: 'quest-a--one.tar.gz', run: refused.run}),
  /refused/u, 'an asset was deleted with no authorization');
  assert.throws(() => deleteSharedEvidenceAsset({
    asset: 'quest-a--one.tar.gz', authorizedAsset: 'quest-a--other.tar.gz',
    run: refused.run}),
  /refused/u, 'an authorization for one asset deleted another');
  assert.deepEqual(refused.calls, [], 'the remote was reached despite refusal');

  const allowed = fakeGh();
  const removed = deleteSharedEvidenceAsset({
    asset: 'quest-a--one.tar.gz', authorizedAsset: 'quest-a--one.tar.gz',
    run: allowed.run});
  assert.equal(removed.asset, 'quest-a--one.tar.gz');
  assert.deepEqual(allowed.calls, [
    `release delete-asset ${EVIDENCE_RELEASE_TAG} quest-a--one.tar.gz --yes`,
  ]);
});

// These transport witnesses begin at the validated-admission boundary. The
// installed reader and its filesystem security checks belong to the controller.
function admittedSource() {
  const sha = 'a'.repeat(40);
  return {sha, credential: () => 'isolated-test-token'};
}

test('lost commit-status response reconciles the exact protected admission on retry', async (t) => {
  const admission = admittedSource();
  let published = [];
  let posts = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      res.end(JSON.stringify({sha: admission.sha, statuses: published,
        total_count: published.length}));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    posts++;
    published = [{...JSON.parse(body), target_url: null}];
    res.destroy(); // GitHub accepted the POST before the connection broke.
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections(); server.close();
  });
  const request = (url, options) => {
    const expected = options.method === 'GET' ?
      `commits/${admission.sha}/status?per_page=100&page=1` : `statuses/${admission.sha}`;
    assert.equal(url, `https://api.github.com/repos/psvensson/lagrange/${expected}`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer isolated-test-token');
    return fetch(`http://127.0.0.1:${server.address().port}/`, options);
  };
  await assert.rejects(deliverPendingAdmission({...admission, request}), /POST transport unavailable/u);
  assert.equal(await deliverPendingAdmission({...admission, request}), 'already delivered');
  assert.equal(posts, 1);
  assert.deepEqual(published, [{context: 'nightly/lab', state: 'pending',
    description: 'Source admitted; lab verification outstanding', target_url: null}]);
  published[0].state = 'error';
  await assert.rejects(deliverPendingAdmission({...admission, request}), /different observation/u);
  assert.equal(posts, 1, 'a retried admission must preserve an existing terminal result');
});

test('nightly status rejects malformed source and incomplete or wrong-SHA status history',
  async () => {
    const admission = admittedSource();
    let posts = 0;
    const cases = [
      {sha: admission.sha, statuses: [], total_count: 7},
      {sha: 'b'.repeat(40), statuses: [], total_count: 0},
    ];
    for (const result of cases) {
      const request = async (_url, options) => {
        if (options.method === 'POST') posts++;
        return {status: 200, json: async () => result};
      };
      await assert.rejects(deliverPendingAdmission({...admission, request}),
        /GitHub combined status response/u);
    }
    assert.equal(posts, 0);
    // The installed loader must reject an untrusted source identifier before
    // any credential read, including on a host without POSIX account APIs.
    await assert.rejects(reportNightlyAdmission({date: '../forged-verdict', credential: () => {
      assert.fail('read credential for invalid admission');
    }}), /nightly-admission-invalid-date/u);
  });

test('new admission delivery requires GitHub to confirm the same exact status', async () => {
  const admission = admittedSource();
  let confirmed = true;
  const request = async (url, options) => {
    if (options.method === 'GET') {
      return {status: 200, json: async () => ({
        sha: admission.sha, statuses: [], total_count: 0,
      })};
    }
    return {status: 201, json: async () => ({...JSON.parse(options.body), target_url: null,
      url: confirmed ? url : 'https://example.invalid/another-commit'})};
  };
  assert.equal(await deliverPendingAdmission({...admission, request}), 'delivered');
  confirmed = false;
  await assert.rejects(deliverPendingAdmission({...admission, request}), /did not confirm/u);
});


test('credentials and transport error text stay outside service diagnostics', async () => {
  const admission = admittedSource();
  const marker = 'fixture-private-value';
  for (const suffix of ['\u0000', '\u007f', '\u00ff', '\nX-Test: value']) {
    await assert.rejects(deliverPendingAdmission({...admission,
      credential: () => marker + suffix, request: () => assert.fail('sent malformed token')}),
    {message: 'invalid status credential'});
  }
  await assert.rejects(deliverPendingAdmission({...admission, request: async () => {
    throw new TypeError(marker);
  }}), {message: 'nightly status GET transport unavailable'});
  await assert.rejects(deliverPendingAdmission({...admission, request: async () => ({status: 200,
    json: async () => {
      throw new SyntaxError(marker);
    },
  })}), {message: 'nightly status GET response unreadable'});
});
