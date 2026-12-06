import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { SHIPMENT } from '../samples/route.js';
import { verifyHistoricalEvidence } from '../src/release/verify.js';
import { hasProblem, ready, setup } from './support.js';

function obtainBundle(ctx) {
  ready(ctx);
  const { permit } = ctx.issue();
  const header = ctx.auth['arrival-desk'];
  const proof = ctx.gateway.proof(header, SHIPMENT, permit.id).proof;
  const evidence = Object.fromEntries([ctx.west, ctx.east].map((leg) =>
    [leg.id, ctx.gateway.canonical(header, SHIPMENT, leg.id, -2, 20).evidence]));
  return { permit, proof, evidence };
}

function rehash(bundle) {
  bundle.proof.digest = createHash('sha256').update(JSON.stringify(bundle.proof.body)).digest('hex');
  bundle.permit.proofDigest = bundle.proof.digest;
}

test('independent offline CLI verifies an exported issued proof without attaching to the live ledger', (t) => {
  const ctx = setup(t);
  const bundle = obtainBundle(ctx);
  bundle.evidence.east.reverse();
  const parent = dirname(ctx.database);
  const config = join(parent, 'registry.json');
  const path = join(parent, 'export.json');
  writeFileSync(config, JSON.stringify(ctx.config));
  writeFileSync(path, JSON.stringify(bundle));
  const audit = spawnSync(process.execPath, ['src/main.js', '--config', config, '--verify', path], { encoding: 'utf8' });
  assert.equal(audit.status, 0, audit.stderr);
  assert.deepEqual(JSON.parse(audit.stdout), {
    shipmentId: SHIPMENT, proofDigest: bundle.proof.digest, verifiedLegs: 2,
  });
  assert.equal(ctx.inspect().latestPermit.status, 'active');
  assert.equal(ctx.redeem(bundle.permit.id).permit.proofDigest, bundle.proof.digest);
});

test('offline proof verification detects missing samples and invalid device signatures', (t) => {
  const ctx = setup(t);
  const original = obtainBundle(ctx);
  const removed = structuredClone(original);
  removed.evidence.west.splice(2, 1);
  assert.throws(() => verifyHistoricalEvidence(ctx.config, removed), /awaiting_samples/);
  const altered = structuredClone(original);
  altered.evidence.west[2].statement.payload.humidityMilliPct--;
  assert.throws(() => verifyHistoricalEvidence(ctx.config, altered), hasProblem('unverified_device', 401));
  const substituted = structuredClone(original);
  substituted.evidence.west[2] = substituted.evidence.east[2];
  assert.throws(() => verifyHistoricalEvidence(ctx.config, substituted), /another leg or shipment/);
  const duplicated = structuredClone(original);
  duplicated.evidence.west.push(duplicated.evidence.west[2]);
  assert.throws(() => verifyHistoricalEvidence(ctx.config, duplicated), /duplicate slot/);
});

test('a recomputed wrapper hash cannot substitute a different station or policy', (t) => {
  const ctx = setup(t);
  const original = obtainBundle(ctx);
  const falseWitness = structuredClone(original);
  falseWitness.proof.body.legs[0].review.operator = 'arrival-desk';
  rehash(falseWitness);
  assert.throws(() => verifyHistoricalEvidence(ctx.config, falseWitness), /authorized arrival witness/);
  const earlyWitness = structuredClone(original);
  earlyWitness.proof.body.legs[0].review.recordedAt = ctx.west.endsAt;
  rehash(earlyWitness);
  assert.throws(() => verifyHistoricalEvidence(ctx.config, earlyWitness), /predates evidence/);
  const changedPolicy = structuredClone(original);
  changedPolicy.proof.body.policy.maxGapMs = 100_000;
  rehash(changedPolicy);
  assert.throws(() => verifyHistoricalEvidence(ctx.config, changedPolicy), /do not match the issued proof/);
});
