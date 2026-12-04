import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {canonicalMainSha, freezeNightlyAdmission, readNightlyAdmission, stockholmDate}
  from '../../scripts/nightly-lab-admission.js';

const FIRST = 'a'.repeat(40);
const SECOND = 'b'.repeat(40);
const MIDNIGHT = '2026-12-03T23:00:00.000Z';
const DATE = '2026-12-04';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nightly-lab-'));
  t.after(() => fs.rmSync(directory, {force: true, recursive: true}));
  const approval = path.join(directory, 'approval');
  fs.writeFileSync(approval, FIRST + '\n', {mode: 0o600});
  return {directory, approval, approvalUid: process.getuid(), mainSha: () => FIRST,
    now: () => new Date(MIDNIGHT)};
}

test('admission enforces the supported controller OS and native filesystem boundary', async (t) => {
  if (process.platform !== 'linux') {
    assert.throws(() => freezeNightlyAdmission(), /linux-controller-required/u);
    return;
  }
  await t.test('midnight freezes the approved SHA and preserves it when main moves', (t) => {
    const options = fixture(t);
    const original = freezeNightlyAdmission(options);
    assert.deepEqual(original, {schema: 'nightly-lab-admission/1', sha: FIRST, date: DATE,
      admittedAt: MIDNIGHT});
    fs.writeFileSync(options.approval, SECOND);
    assert.deepEqual(freezeNightlyAdmission({...options, mainSha() {
      assert.fail('an existing nightly candidate is already frozen');
    }}), original);
    assert.deepEqual(readNightlyAdmission(options.directory, DATE, process.getuid()), original);
    assert.deepEqual(fs.readdirSync(options.directory).sort(), [DATE + '.json', 'approval']);
  });

  await t.test('refuses unknown, changed or malformed source without publishing partial input', (t) => {
    const options = fixture(t);
    assert.throws(() => freezeNightlyAdmission({...options, mainSha: () => SECOND}),
      /main-not-approved/u);
    assert.throws(() => freezeNightlyAdmission({...options, mainSha() {
      fs.writeFileSync(options.approval, SECOND);
      return FIRST;
    }}), /input-changed/u);
    fs.writeFileSync(options.approval, FIRST + '\n\n');
    assert.throws(() => freezeNightlyAdmission(options), /invalid-approval/u);
    fs.unlinkSync(options.approval);
    assert.throws(() => freezeNightlyAdmission(options), {code: 'ENOENT'});
    assert.deepEqual(fs.readdirSync(options.directory), []);
  });

  await t.test('calendar admission rejects late wakeups across daylight saving and during fetch', (t) => {
    const options = fixture(t);
    for (const late of ['2026-12-04T05:00:00Z', '2026-03-29T04:00:00Z', '2026-10-25T05:00:00Z']) {
      assert.throws(() => freezeNightlyAdmission({...options, now: () => new Date(late),
        mainSha() {
          assert.fail('late admission must finish before fetching');
        }}), /window-closed/u);
    }
    const clock = [MIDNIGHT, MIDNIGHT, '2026-12-04T05:00:00Z'];
    assert.throws(() => freezeNightlyAdmission({...options, now: () => new Date(clock.shift())}),
      /window-closed/u);
    assert.equal(stockholmDate(new Date(MIDNIGHT)), DATE);
    assert.deepEqual(fs.readdirSync(options.directory), ['approval']);
  });

  await t.test('protects the approved SHA, date path and immutable state against substitution', (t) => {
    const options = fixture(t);
    const state = path.join(options.directory, DATE + '.json');
    fs.symlinkSync('missing', state);
    assert.throws(() => freezeNightlyAdmission(options), {code: 'ELOOP'});
    fs.unlinkSync(state);
    fs.chmodSync(options.approval, 0o666);
    assert.throws(() => freezeNightlyAdmission(options), /file-untrusted/u);
    fs.chmodSync(options.approval, 0o600);
    fs.symlinkSync(options.approval, state);
    assert.throws(() => freezeNightlyAdmission({...options, approval: state}), {code: 'ELOOP'});
    fs.unlinkSync(state);
    fs.writeFileSync(state, '{"schema":"forged"}', {mode: 0o600});
    assert.throws(() => freezeNightlyAdmission(options), /invalid-record/u);
    assert.throws(() => readNightlyAdmission(options.directory, '../approval', process.getuid()),
      /invalid-date/u);
    fs.chmodSync(options.directory, 0o777);
    assert.throws(() => freezeNightlyAdmission(options), /directory-untrusted/u);
  });

  await t.test('concurrent creation keeps the first admission timestamp', (t) => {
    const options = fixture(t);
    const later = new Date('2026-12-03T23:01:00Z');
    const first = freezeNightlyAdmission({...options, now: () => later, mainSha() {
      freezeNightlyAdmission(options);
      return FIRST;
    }});
    assert.equal(first.admittedAt, MIDNIGHT);
    assert.deepEqual(fs.readdirSync(options.directory).sort(), [DATE + '.json', 'approval']);
  });

  await t.test('concurrent attempts cannot replace the winning frozen SHA', (t) => {
    const options = fixture(t);
    let winning = null;
    assert.throws(() => freezeNightlyAdmission({...options, mainSha() {
      fs.writeFileSync(options.approval, SECOND);
      winning = freezeNightlyAdmission({...options, mainSha: () => SECOND});
      return FIRST;
    }}), /input-changed/u);
    assert.equal(winning.sha, SECOND);
    assert.deepEqual(freezeNightlyAdmission(options), winning);
  });
});

test('Git reads only canonical HTTPS main and refuses missing or ambiguous observations', () => {
  const line = FIRST + '\trefs/heads/main\n';
  assert.equal(canonicalMainSha((binary, args, options) => {
    assert.equal(binary, '/usr/bin/git');
    assert.deepEqual(args.slice(-2), ['https://github.com/psvensson/lagrange.git',
      'refs/heads/main']);
    assert.equal(options.cwd, '/');
    assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(options.env.GIT_ALLOW_PROTOCOL, 'https');
    assert.equal(options.env.SSH_AUTH_SOCK, undefined);
    assert.equal(options.env.GH_TOKEN, undefined);
    return {status: 0, stdout: line};
  }), FIRST);
  for (const result of [{status: 2, stdout: line}, {status: 0, stdout: line + line},
    {status: 0, stdout: FIRST + '\trefs/heads/unreviewed\n'}, {status: null, stdout: null}]) {
    assert.throws(() => canonicalMainSha(() => result), /canonical-main-unavailable/u);
  }
});

test('the management receiver binds the frozen source and retains uncertain enqueues', async (t) => {
  const {deliverNightlyDispatch} = await import('../../scripts/lab/nightly-dispatch.js');
  const admission = {date: DATE, sha: FIRST};
  const {directory} = fixture(t);
  const started = [];
  const options = {directory, uid: process.getuid(), current: () => admission,
    start(date) {
      started.push(date); throw new Error('systemd unavailable');
    }};
  assert.throws(() => deliverNightlyDispatch(DATE, SECOND, options), /admission-mismatch/u);
  assert.throws(() => deliverNightlyDispatch('2026-12-03', FIRST, options), /admission-mismatch/u);
  assert.throws(() => deliverNightlyDispatch(DATE, FIRST, options), /systemd unavailable/u);
  assert.throws(() => deliverNightlyDispatch(DATE, FIRST, options), /already-claimed/u);
  assert.deepEqual(started, [DATE]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, DATE + '.json'))), admission);
});

test('a clock rollover after claiming the dispatch prevents the enqueue', async (t) => {
  const {deliverNightlyDispatch} = await import('../../scripts/lab/nightly-dispatch.js');
  const {directory} = fixture(t);
  let observations = 0;
  const options = {directory, uid: process.getuid(), current() {
    if (++observations === 3) throw new Error('window closed');
    return {date: DATE, sha: FIRST};
  }, start() {
    assert.fail('closed window started work');
  }};
  assert.throws(() => deliverNightlyDispatch(DATE, FIRST, options), /window closed/u);
  assert.equal(fs.existsSync(path.join(directory, DATE + '.json')), true);
});

test('dispatch requires a complete affirmative reply on the local socket', async (t) => {
  const {createServer} = await import('node:net');
  const {once} = await import('node:events');
  const {requestNightlyDispatch} = await import('../../scripts/lab/nightly-dispatch.js');
  const {directory} = fixture(t);
  const socketPath = path.join(directory, 'dispatch.sock');
  let reply = '{"accepted":true}\n';
  const received = [];
  const server = createServer({allowHalfOpen: true}, (socket) => {
    let line = '';
    socket.on('data', (bytes) => {
      line += bytes.toString();
    });
    socket.on('end', () => {
      received.push(line); socket.end(reply);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => server.close());
  const record = {date: DATE, sha: FIRST, schema: 'private'};
  await requestNightlyDispatch(record, socketPath);
  for (const bad of ['', '{"accepted":false}\n', '{"accepted":true}\nextra', 'x'.repeat(65)]) {
    reply = bad;
    await assert.rejects(requestNightlyDispatch(record, socketPath), /handoff-unconfirmed/u);
  }
  assert.deepEqual([...new Set(received)], [JSON.stringify({date: DATE, sha: FIRST}) + '\n']);
});
