import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { manifestDigest, parseEnvelope, signingBytes, statementDigest } from '../src/wire/envelope.js';
import { utf8Json } from '../src/wire/fields.js';
import { readRegistry } from '../src/wire/registry.js';
import { SHIPMENT } from '../samples/route.js';
import { hasProblem, setup } from './support.js';

test('statement normalization is portable and signature identity is independent of object key order', (t) => {
  const ctx = setup(t);
  const item = ctx.sample(ctx.west, 1, 75_000);
  const input = item.statement;
  const body = {
    ...Object.fromEntries(Object.entries(input).reverse()),
    payload: { humidityMilliPct: 80_000, temperatureMilliC: 13_000, seq: 1 },
  };
  const expected = 'coldchain-gateway:signed-envelope:v1\n' +
    '{"protocol":"coldchain.evidence.v1","shipmentId":"fruit-route","legId":"west","deviceId":"probe-a",' +
    '"kind":"sample","capturedAt":1790000075000,"payload":{"seq":1,"temperatureMilliC":13000,"humidityMilliPct":80000}}';
  assert.equal(signingBytes(body).toString(), expected);
  const first = ctx.gateway.ingest(item);
  ctx.advance(1_000);
  const replay = ctx.gateway.ingest({ signature: item.signature, statement: body });
  assert.equal(first.digest, createHash('sha256').update(expected).digest('hex'));
  assert.deepEqual(replay, {
    digest: first.digest, disposition: 'duplicate', originalDisposition: 'accepted', receivedAt: first.receivedAt,
  });
  assert.equal(ctx.inspect().legs[0].evidence.sampleCount, 1);
  assert.equal(ctx.inspect().legs[0].quarantine, null);
});

test('Ed25519 authentication and leg authorization fail without leaving durable evidence', (t) => {
  const ctx = setup(t);
  const good = ctx.sample(ctx.west, 0, 15_000);
  const altered = structuredClone(good);
  altered.statement.payload.temperatureMilliC += 1;
  assert.throws(() => ctx.gateway.ingest(altered), hasProblem('unverified_device', 401));
  const mismatched = ctx.sample(ctx.west, 0, 15_000, { signer: 'probe-b' });
  assert.throws(() => ctx.gateway.ingest(mismatched), hasProblem('unverified_device', 401));
  const unassigned = ctx.sample(ctx.west, 0, 15_000, { deviceId: 'probe-b' });
  assert.throws(() => ctx.gateway.ingest(unassigned), hasProblem('outside_device_scope', 403));
  const unknownShipment = ctx.sample(ctx.west, 0, 15_000, { shipmentId: 'another' });
  assert.throws(() => ctx.gateway.ingest(unknownShipment), hasProblem('outside_device_scope', 403));
  assert.deepEqual(ctx.gateway.audit(ctx.auth['origin-desk'], SHIPMENT, 0, 25).entries, []);
  assert.equal(ctx.gateway.ingest(good).disposition, 'accepted');
});

test('structural validation rejects noncanonical signatures and unbound statement fields', (t) => {
  const ctx = setup(t);
  const input = ctx.sample(ctx.east, 0, 15_000);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(input.signature.at(-1));
  const noncanonical = input.signature.slice(0, -1) + alphabet[last | 1];
  assert.throws(() => parseEnvelope({ ...input, signature: noncanonical }), hasProblem('invalid_input', 400));
  assert.throws(() => parseEnvelope({ ...input, signature: input.signature + '==' }), hasProblem('invalid_input', 400));
  assert.throws(() => parseEnvelope({ ...input, context: 'ignored' }), hasProblem('invalid_input', 400));
  assert.throws(() => parseEnvelope({
    ...input, statement: { ...input.statement, payload: { ...input.statement.payload, seq: -0 } },
  }), hasProblem('invalid_input', 400));
  assert.throws(() => parseEnvelope({
    ...input, statement: { ...input.statement, payload: { ...input.statement.payload, seq: 4096 } },
  }), hasProblem('invalid_input', 400));
  assert.throws(() => parseEnvelope({
    ...input, statement: { ...input.statement, protocol: 'coldchain.evidence.v2' },
  }), hasProblem('invalid_input', 400));
  assert.equal(ctx.inspect().legs[1].evidence.sampleCount, 0);
});

test('signature purpose and ordered manifest are independently reproducible', (t) => {
  const ctx = setup(t);
  const { samples, seal } = ctx.messages(ctx.west);
  const hashes = samples.map(({ statement }) => statementDigest(statement));
  const manual = createHash('sha256').update('coldchain-gateway:leg-manifest:v1\n' + hashes.join('\n') + '\n');
  assert.equal(manual.digest('hex'), seal.statement.payload.manifest);
  assert.notEqual(manifestDigest(hashes.toReversed()), seal.statement.payload.manifest);
  assert.throws(() => manifestDigest([hashes[0].toUpperCase()]), hasProblem('invalid_input', 400));

  const badSignature = ctx.signBytes('probe-a', Buffer.from(JSON.stringify(seal.statement)));
  assert.throws(() => ctx.gateway.ingest({ ...seal, signature: badSignature }), hasProblem('unverified_device', 401));
});

test('valid signatures are still constrained by the configured observation window', (t) => {
  const ctx = setup(t);
  const valid = ctx.sample(ctx.east, 0, 0);
  const tooEarly = ctx.sample(ctx.east, 0, -1);
  const tooLate = ctx.sample(ctx.east, 1, 150_001);
  const earlySeal = ctx.seal(ctx.east, [valid], { capturedAt: ctx.east.endsAt - 1 });
  const futureSeal = ctx.seal(ctx.east, [valid], { capturedAt: ctx.clock() + ctx.config.futureSkewMs + 1 });
  assert.throws(() => ctx.gateway.ingest(tooEarly), hasProblem('outside_observation_window', 422));
  assert.throws(() => ctx.gateway.ingest(tooLate), hasProblem('outside_observation_window', 422));
  assert.throws(() => ctx.gateway.ingest(earlySeal), hasProblem('premature_seal', 422));
  assert.throws(() => ctx.gateway.ingest(futureSeal), hasProblem('future_statement', 422));
  assert.equal(ctx.gateway.ingest(valid).disposition, 'accepted');
  const boundary = ctx.seal(ctx.east, [valid], { capturedAt: ctx.clock() + ctx.config.futureSkewMs });
  assert.equal(ctx.gateway.ingest(boundary).disposition, 'accepted');
});

test('JSON edge rejects ambiguous keys even with escaped spellings and nested arrays', () => {
  const parse = (source) => utf8Json(Buffer.from(source));
  assert.deepEqual(parse('{"q":[{"a":"[},\\""}, {"a":1}],"other":{"a":7}}'), {
    q: [{ a: '[},"' }, { a: 1 }],
    other: { a: 7 },
  });
  assert.throws(() => parse('{"a":[{"b":1,"\\u0062":2}]}'), hasProblem('invalid_input', 400));
  assert.throws(() => parse('{"a":[{},{}],"a":true}'), hasProblem('invalid_input', 400));
  assert.throws(() => parse('['.repeat(33) + '0' + ']'.repeat(33)), hasProblem('invalid_input', 400));
  assert.throws(() => utf8Json(Buffer.from([0xc0, 0x80])), hasProblem('invalid_input', 400));
});

test('registry locks protocol identities and prerequisite station roles', (t) => {
  const ctx = setup(t);
  const change = (modify) => {
    const copy = structuredClone(ctx.config);
    modify(copy);
    return () => readRegistry(copy);
  };
  assert.throws(change((config) => {
    config.devices[1].publicKey = config.devices[0].publicKey;
  }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => {
    config.operators[1].tokenHash = config.operators[0].tokenHash;
  }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => {
    config.operators = config.operators.filter(({ site }) => site !== 'border');
  }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => {
    config.shipments[0].legs[1].startsAt++;
  }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => {
    config.shipments[0].policy.maxHumidityMilliPct = 10_000;
  }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => {
    config.shipments[0].legs[0].deviceId = 'outside';
  }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => {
    config.shipments[0].legs[0].to = 'external';
  }), hasProblem('invalid_input', 400));
});
