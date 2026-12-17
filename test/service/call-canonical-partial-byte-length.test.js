import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';

import {
  CANONICAL_PARTIAL_GOLDEN_VECTORS,
  PARTIAL_CODEC_ERROR_CODE,
  decodeCanonicalGroupKey,
  decodeCanonicalPartialEnvelope,
  decodeCanonicalPartialValue,
  decodeCanonicalPartialWire,
  encodeCanonicalGroupKey,
  encodeCanonicalPartialEnvelope,
  encodeCanonicalPartialValue,
  renderGuestCanonicalPartialCodecSource,
  validateCanonicalPartialValue,
} from '../../src/service/call-canonical-partial-codec.js';
import {prepareFusedReduceInputs} from '../../src/service/call-cell-fused-reduce-contract.js';
import {CALL_CELL_PARTIAL_KEY_PREFIX} from '../../src/service/call-cell-routing-contract.js';

const EXPECTED_GUEST_UTF8_FN = [
  'function utf8ByteLength(text) {',
  '  return UTF8_TEXT_ENCODER.encode(text).byteLength;',
  '}',
].join('\n');

const EXPECTED_GUEST_ENCODER_LINE = 'const UTF8_TEXT_ENCODER = new globalThis.TextEncoder();';

function loadIsolatedGuestCodec() {
  const source = renderGuestCanonicalPartialCodecSource();
  const context = vm.createContext({TextEncoder: globalThis.TextEncoder});
  vm.runInContext(source, context);
  return {
    evalInGuest: (expr) => vm.runInContext(expr, context),
    source,
  };
}

test('1. host UTF-8 byte limits match exact multibyte, non-BMP, and escaped string boundaries',
  () => {
    // 'Å' (2) + '€' (3) + '😀' (4) + '𠮷' (4) = 13 UTF-8 bytes (UTF-16 length = 6).
    const multibyte = 'Å€😀𠮷';
    assert.equal(multibyte.length, 6);
    assert.equal(Buffer.byteLength(multibyte, 'utf8'), 13);

    assert.equal(validateCanonicalPartialValue(multibyte, {maxStringBytes: 13}), multibyte);
    assert.throws(
      () => validateCanonicalPartialValue(multibyte, {maxStringBytes: 12}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );

    // Record field keys obey the same exact UTF-8 byte boundary.
    const keyedRecord = {[multibyte]: 1};
    assert.deepEqual(
      validateCanonicalPartialValue(keyedRecord, {maxStringBytes: 13}),
      keyedRecord,
    );
    assert.throws(
      () => validateCanonicalPartialValue(keyedRecord, {maxStringBytes: 12}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );

    // Escaping expands raw string bytes (7) to wire bytes (12):
    // raw: '"' (1) + '\n' (1) + '\\' (1) + '😀' (4) = 7
    // wire: '"\"\n\\😀"' = 1 + 2 + 2 + 2 + 4 + 1 = 12
    const escaped = '"\n\\😀';
    assert.equal(Buffer.byteLength(escaped, 'utf8'), 7);
    const escapedWire = encodeCanonicalPartialValue(escaped, {
      maxStringBytes: 7,
      maxContributionBytes: 12,
    });
    assert.equal(Buffer.byteLength(escapedWire, 'utf8'), 12);
    assert.equal(
      decodeCanonicalPartialValue(escapedWire, {
        maxStringBytes: 7,
        maxContributionBytes: 12,
      }),
      escaped,
    );
    assert.throws(
      () => encodeCanonicalPartialValue(escaped, {
        maxStringBytes: 6,
        maxContributionBytes: 100,
      }),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    assert.throws(
      () => encodeCanonicalPartialValue(escaped, {
        maxStringBytes: 100,
        maxContributionBytes: 11,
      }),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    assert.throws(
      () => decodeCanonicalPartialValue(escapedWire, {
        maxStringBytes: 6,
        maxContributionBytes: 100,
      }),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    assert.throws(
      () => decodeCanonicalPartialValue(escapedWire, {
        maxStringBytes: 100,
        maxContributionBytes: 11,
      }),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
  });

test('2. structured partial value, wire, and envelope enforce exact at-limit and +1 byte bounds',
  () => {
    const structured = {'k': 'Grön\n𠮷', '😀': [1, -0, true, null]};
    const wire = encodeCanonicalPartialValue(structured);
    assert.equal(wire, '{"k":"Grön\\n𠮷","😀":[1,0,true,null]}');
    const exactWireBytes = Buffer.byteLength(wire, 'utf8');
    assert.equal(exactWireBytes, 42);

    assert.equal(
      encodeCanonicalPartialValue(structured, {maxContributionBytes: exactWireBytes}),
      wire,
    );
    assert.throws(
      () => encodeCanonicalPartialValue(structured, {
        maxContributionBytes: exactWireBytes - 1,
      }),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    assert.deepEqual(
      decodeCanonicalPartialValue(wire, {maxContributionBytes: exactWireBytes}),
      {'k': 'Grön\n𠮷', '😀': [1, 0, true, null]},
    );
    assert.throws(
      () => decodeCanonicalPartialValue(wire, {maxContributionBytes: exactWireBytes - 1}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    const decodedWire = decodeCanonicalPartialWire(wire, {
      maxContributionBytes: exactWireBytes,
    });
    assert.equal(decodedWire.canonicalValueJson, wire);
    assert.throws(
      () => decodeCanonicalPartialWire(wire, {maxContributionBytes: exactWireBytes - 1}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );

    // Envelope boundary: {"schema":"lagrange.partial.v1","v":1,"value":"Å😀"} = 55 bytes.
    const envWire = encodeCanonicalPartialEnvelope('Å😀');
    const exactEnvBytes = Buffer.byteLength(envWire, 'utf8');
    assert.equal(exactEnvBytes, 55);
    assert.equal(
      encodeCanonicalPartialEnvelope('Å😀', {maxContributionBytes: exactEnvBytes}),
      envWire,
    );
    assert.throws(
      () => encodeCanonicalPartialEnvelope('Å😀', {maxContributionBytes: exactEnvBytes - 1}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    assert.equal(
      decodeCanonicalPartialEnvelope(envWire, {maxContributionBytes: exactEnvBytes}).value,
      'Å😀',
    );
    assert.throws(
      () => decodeCanonicalPartialEnvelope(envWire, {maxContributionBytes: exactEnvBytes - 1}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
  });

test('3. group keys enforce exact multibyte, non-BMP, and NUL-prefixed byte boundaries', () => {
  // 'Grön-𠮷-😀' = 1+1+2+1+1+4+1+4 = 15 UTF-8 bytes.
  const groupKey = 'Grön-𠮷-😀';
  assert.equal(Buffer.byteLength(groupKey, 'utf8'), 15);
  assert.equal(encodeCanonicalGroupKey(groupKey, {maxGroupKeyBytes: 15}), groupKey);
  assert.equal(decodeCanonicalGroupKey(groupKey, {maxGroupKeyBytes: 15}), groupKey);
  assert.throws(
    () => encodeCanonicalGroupKey(groupKey, {maxGroupKeyBytes: 14}),
    (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
  );
  assert.throws(
    () => decodeCanonicalGroupKey(groupKey, {maxGroupKeyBytes: 14}),
    (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_GROUP_KEY,
  );

  // NUL-prefixed key '\u0000Å𠮷' = 1+2+4 = 7 raw bytes; wire carries '\u0000str:' prefix.
  const nulKey = '\u0000Å𠮷';
  assert.equal(Buffer.byteLength(nulKey, 'utf8'), 7);
  const wireNulKey = encodeCanonicalGroupKey(nulKey, {maxGroupKeyBytes: 7});
  assert.equal(wireNulKey, `\u0000str:${nulKey}`);
  assert.equal(decodeCanonicalGroupKey(wireNulKey, {maxGroupKeyBytes: 7}), nulKey);
  assert.throws(
    () => encodeCanonicalGroupKey(nulKey, {maxGroupKeyBytes: 6}),
    (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
  );
  assert.throws(
    () => decodeCanonicalGroupKey(wireNulKey, {maxGroupKeyBytes: 6}),
    (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_GROUP_KEY,
  );
});

test('4. malformed wire, unpaired surrogates, non-canonical JSON, duplicates and limits reject',
  () => {
    for (const badUnicode of ['\uD800', '\uDC00', '\uDC00\uD800', 'ok\uD83D']) {
      assert.throws(
        () => encodeCanonicalPartialValue(badUnicode),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_UNICODE_STRING,
      );
      assert.throws(
        () => decodeCanonicalPartialValue(`"${badUnicode}"`),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_UNICODE_STRING,
      );
      assert.throws(
        () => encodeCanonicalGroupKey(badUnicode),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_UNICODE_STRING,
      );
      assert.throws(
        () => decodeCanonicalGroupKey(badUnicode),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_UNICODE_STRING,
      );
    }

    assert.throws(
      () => decodeCanonicalPartialValue('"\\uD800"'),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_UNICODE_STRING,
    );
    for (const malformed of ['', '{"a":', 123, null]) {
      assert.throws(
        () => decodeCanonicalPartialValue(malformed),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.MALFORMED_PARTIAL_WIRE,
      );
    }
    for (const nonCanonical of ['{"b":1,"a":2}', '{"a": 1}', '-0']) {
      assert.throws(
        () => decodeCanonicalPartialValue(nonCanonical),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.NON_CANONICAL_PARTIAL_WIRE,
      );
    }
    assert.throws(
      () => decodeCanonicalPartialValue('{"a":1,"a":2}'),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.DUPLICATE_OBJECT_KEY,
    );
    assert.throws(
      () => encodeCanonicalPartialValue(Number.MAX_SAFE_INTEGER + 1),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.UNSAFE_INTEGER_VALUE,
    );
    assert.throws(
      () => encodeCanonicalPartialValue([[[]]], {maxDepth: 2}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.DEPTH_OVERFLOW,
    );
    for (const badGroupKey of ['', null, undefined]) {
      assert.throws(
        () => encodeCanonicalGroupKey(badGroupKey),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_GROUP_KEY,
      );
      assert.throws(
        () => decodeCanonicalGroupKey(badGroupKey),
        (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.INVALID_GROUP_KEY,
      );
    }
  });

test('5. guest codec stays TextEncoder-only with no Buffer reference and matches host results',
  () => {
    const {evalInGuest, source} = loadIsolatedGuestCodec();
    assert.equal(source.includes(EXPECTED_GUEST_ENCODER_LINE), true);
    assert.equal(source.includes(EXPECTED_GUEST_UTF8_FN), true);
    assert.equal(source.includes('Buffer'), false);
    assert.equal(evalInGuest('typeof Buffer'), 'undefined');

    // Golden vectors match identically between host and Buffer-free guest.
    assert.equal(evalInGuest('encodeCanonicalPartialValue(-0)'), '0');
    for (const vector of CANONICAL_PARTIAL_GOLDEN_VECTORS) {
      assert.equal(encodeCanonicalPartialValue(vector.input), vector.canonicalWire);
      const wireLit = JSON.stringify(vector.canonicalWire);
      assert.equal(
        evalInGuest(`encodeCanonicalPartialValue(decodeCanonicalPartialValue(${wireLit}))`),
        vector.canonicalWire,
      );
      const guestDecodedJson = evalInGuest(
        `JSON.stringify(decodeCanonicalPartialValue(${wireLit}))`,
      );
      assert.deepEqual(
        decodeCanonicalPartialValue(vector.canonicalWire),
        JSON.parse(guestDecodedJson),
      );
    }

    // Multibyte boundary and rejection parity between host and guest.
    const sample = {
      amount: 13,
      code: 'ÅBC',
      data: {'__status': null, '😀': true},
      keys: ['𠮷', 'Grön', 'abc', '"\n\\'],
      n: [1, 2, -0, 12.5],
    };
    const sampleExpr =
      `({amount:13,code:${JSON.stringify(sample.code)},` +
      `data:${JSON.stringify(sample.data)},` +
      `keys:${JSON.stringify(sample.keys)},` +
      'n:[1,2,-0,12.5]})';
    const hostWire = encodeCanonicalPartialValue(sample);
    const guestWire = evalInGuest(`encodeCanonicalPartialValue(${sampleExpr})`);
    assert.equal(guestWire, hostWire);

    const exactBytes = Buffer.byteLength(hostWire, 'utf8');
    assert.equal(
      encodeCanonicalPartialValue(sample, {maxContributionBytes: exactBytes}),
      evalInGuest(
        `encodeCanonicalPartialValue(${sampleExpr}, {maxContributionBytes: ${exactBytes}})`,
      ),
    );
    assert.throws(
      () => encodeCanonicalPartialValue(sample, {maxContributionBytes: exactBytes - 1}),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );
    assert.throws(
      () => evalInGuest(
        `encodeCanonicalPartialValue(${sampleExpr}, {maxContributionBytes: ${exactBytes - 1}})`,
      ),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );

    const key = 'Grön-𠮷-😀';
    const keyLit = JSON.stringify(key);
    assert.equal(
      encodeCanonicalGroupKey(key, {maxGroupKeyBytes: 15}),
      evalInGuest(`encodeCanonicalGroupKey(${keyLit}, {maxGroupKeyBytes: 15})`),
    );
    assert.throws(
      () => evalInGuest(`encodeCanonicalGroupKey(${keyLit}, {maxGroupKeyBytes: 14})`),
      (err) => err?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
    );

    // End-to-end prepareFusedReduceInputs parity with multibyte partials.
    const prepared = prepareFusedReduceInputs({
      formattedPartials: [
        {key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k-0`, partial: hostWire},
        {key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k-1`, partial: hostWire},
      ],
      invocationId: 'vtest#call-1#slot-1',
      partitionId: 'p1',
      rawRunResult: '{"ok":true}',
      route: {replicaId: 'r1'},
      spec: {partialByteLimit: 200000, partialLimit: 20},
      userArgumentsJson: '{}',
    });
    assert.equal(prepared.encodedPartials.length, 2);
    assert.equal(prepared.partials.length, 2);
    assert.equal(prepared.encodedPartials[0][1], hostWire);
    assert.equal(prepared.encodedPartials[1][1], hostWire);
  });
