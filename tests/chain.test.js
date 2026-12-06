import assert from 'node:assert/strict';
import test from 'node:test';
import { statementDigest } from '../src/wire/envelope.js';
import { SHIPMENT } from '../samples/route.js';
import { complete, hasProblem, setup, witness } from './support.js';

test('late samples close specific holes and transform a pending seal into reviewable evidence after restart', (t) => {
  const ctx = setup(t);
  const { samples, seal } = ctx.messages(ctx.west);
  ctx.gateway.ingest(seal);
  ctx.gateway.ingest(samples[1]);
  const blocked = ctx.inspect().legs[0];
  assert.deepEqual(blocked.evidence.missing, [{ from: 0, through: 0 }, { from: 2, through: 2 }]);
  assert.equal(blocked.evidence.manifestMatches, null);
  assert.equal(blocked.conditions, null);
  assert.throws(() => witness(ctx, ctx.west, seal),
    hasProblem('review_evidence_unverified', 409, { reasons: ['awaiting_samples'] }));
  ctx.restart();
  ctx.gateway.ingest(samples[2]);
  assert.deepEqual(ctx.inspect().legs[0].evidence.missing, [{ from: 0, through: 0 }]);
  ctx.gateway.ingest(samples[0]);
  const verified = ctx.inspect().legs[0];
  assert.equal(verified.evidence.actualManifest, seal.statement.payload.manifest);
  assert.equal(verified.evidence.manifestMatches, true);
  assert.equal(verified.conditions.largestGapMs, 60_000);
  assert.deepEqual(verified.reasons, ['awaiting_review']);
  assert.equal(witness(ctx, ctx.west, seal).review.sealDigest, verified.evidence.sealDigest);
  assert.deepEqual(ctx.inspect().legs.map((leg) => leg.eligible), [true, false]);
});

test('final digest mismatch remains unqualified even with all claimed samples present', (t) => {
  const ctx = setup(t);
  const { samples } = ctx.messages(ctx.west);
  const seal = ctx.seal(ctx.west, samples.toReversed());
  complete(ctx, ctx.west, { samples, seal });
  const leg = ctx.inspect().legs[0];
  assert.deepEqual(leg.evidence.missing, []);
  assert.notEqual(leg.evidence.actualManifest, leg.evidence.declaredManifest);
  assert.equal(leg.evidence.manifestMatches, false);
  assert.equal(leg.conditions, null);
  assert.deepEqual(leg.reasons, ['manifest_mismatch']);
  assert.throws(() => witness(ctx, ctx.west, seal),
    hasProblem('review_evidence_unverified', 409, { reasons: ['manifest_mismatch'] }));
});

test('a temperature violation and an independent tail gap survive a positive station witness', (t) => {
  const ctx = setup(t);
  const samples = [
    ctx.sample(ctx.west, 0, 15_000),
    ctx.sample(ctx.west, 1, 48_000, { temperature: 14_001 }),
    ctx.sample(ctx.west, 2, 70_000, { humidity: 95_001 }),
  ];
  const seal = complete(ctx, ctx.west, { samples, seal: ctx.seal(ctx.west, samples) });
  witness(ctx, ctx.west, seal);
  witness(ctx, ctx.east, complete(ctx, ctx.east));
  const leg = ctx.inspect().legs[0];
  assert.equal(leg.conditions.maximumTemperature, 14_001);
  assert.equal(leg.conditions.maximumHumidity, 95_001);
  assert.equal(leg.conditions.largestGapMs, 80_000);
  assert.deepEqual(leg.conditions.breaches, [
    { code: 'observation_gap', afterSlot: 2 },
    { code: 'temperature_outside_policy', slot: 1 },
    { code: 'humidity_outside_policy', slot: 2 },
  ]);
  assert.equal(leg.review.decision, 'approve');
  assert.throws(() => ctx.issue(), hasProblem('shipment_on_hold', 409, {
    blockers: [{ legId: 'west', reasons: ['observation_gap', 'temperature_outside_policy', 'humidity_outside_policy'] }],
  }));
});

test('capture sequence and route endpoints both contribute to gap and time decisions', (t) => {
  const ctx = setup(t);
  const samples = [
    ctx.sample(ctx.east, 0, 80_000, { temperature: 12_000, humidity: 60_000 }),
    ctx.sample(ctx.east, 1, 70_000, { temperature: 14_000, humidity: 95_000 }),
    ctx.sample(ctx.east, 2, 136_000),
  ];
  complete(ctx, ctx.east, { samples, seal: ctx.seal(ctx.east, samples) });
  const { conditions } = ctx.inspect().legs[1];
  assert.equal(conditions.minimumTemperature, 12_000);
  assert.equal(conditions.minimumHumidity, 60_000);
  assert.equal(conditions.largestGapMs, 80_000);
  assert.deepEqual(conditions.breaches, [
    { code: 'non_monotonic_capture', slot: 1 },
    { code: 'observation_gap', afterSlot: null },
  ]);
});

test('an undersized seal quarantines the leg in either arrival order and preserves the first contradiction', (t) => {
  const ctx = setup(t);
  const w = ctx.sample(ctx.west, 3, 75_000);
  const e = ctx.sample(ctx.east, 3, 75_000);
  const wSeal = ctx.seal(ctx.west, [], { sampleCount: 2 });
  const eSeal = ctx.seal(ctx.east, [], { sampleCount: 2 });
  ctx.gateway.ingest(w);
  const rejectedSeal = ctx.gateway.ingest(wSeal);
  assert.equal(rejectedSeal.code, 'seal_excludes_sample');
  ctx.gateway.ingest(eSeal);
  const rejectedSample = ctx.gateway.ingest(e);
  assert.equal(rejectedSample.code, 'sample_outside_seal');
  assert.equal(ctx.inspect().legs[0].evidence.sealDigest, null);
  assert.equal(ctx.inspect().legs[1].evidence.sampleCount, 0);
  const pending = ctx.gateway.ingest(ctx.sample(ctx.east, 0, 10_000));
  assert.deepEqual({ disposition: pending.disposition, code: pending.code },
    { disposition: 'closed', code: 'sample_outside_seal' });
  ctx.restart();
  const replay = ctx.gateway.ingest(e);
  assert.equal(replay.originalDisposition, 'quarantined');
  assert.equal(replay.receivedAt, rejectedSample.receivedAt);
  const observed = ctx.gateway.evidence(ctx.auth['origin-desk'], SHIPMENT, 'west', rejectedSeal.digest);
  assert.equal(observed.category, 'contradiction');
  assert.equal(observed.signature, wSeal.signature);
});

test('one independent destination witness is authorized and immutable for a verified seal', (t) => {
  const ctx = setup(t);
  const seal = complete(ctx, ctx.west);
  const fields = {
    requestId: 'board_hold',
    sealDigest: statementDigest(seal.statement),
    decision: 'hold',
    note: 'Physical seal check pending',
  };
  assert.throws(() => ctx.gateway.review(ctx.auth['arrival-desk'], SHIPMENT, 'west', fields),
    hasProblem('operator_scope_denied', 403));
  assert.throws(() => witness(ctx, ctx.west, seal, { sealDigest: '0'.repeat(64) }),
    hasProblem('review_wrong_seal', 409));
  assert.throws(() => witness(ctx, ctx.west, seal, { ...fields, note: '' }),
    hasProblem('invalid_input', 400));
  const result = witness(ctx, ctx.west, seal, fields);
  ctx.advance(5_000);
  assert.deepEqual(witness(ctx, ctx.west, seal, fields), { replayed: true, review: result.review });
  assert.throws(() => witness(ctx, ctx.west, seal, { ...fields, note: 'Revised' }),
    hasProblem('review_already_recorded', 409));
  assert.deepEqual(ctx.inspect().legs[0].reasons, ['review_hold']);
  assert.equal(ctx.inspect().legs[0].review.site, 'border');
});
