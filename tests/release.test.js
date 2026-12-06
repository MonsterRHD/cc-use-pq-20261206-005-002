import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { SHIPMENT } from '../samples/route.js';
import { statementDigest } from '../src/wire/envelope.js';
import { complete, hasProblem, ready, setup, witness } from './support.js';

test('issuing an exact permit twice reuses its ID and immutable evidence proof', (t) => {
  const ctx = setup(t);
  ready(ctx);
  const issued = ctx.issue();
  const id = issued.permit.id;
  const proofPackage = ctx.gateway.proof(ctx.auth['origin-desk'], SHIPMENT, id);
  const { proof } = proofPackage;
  assert.equal(proof.digest, createHash('sha256').update(JSON.stringify(proof.body)).digest('hex'));
  assert.equal(proof.digest, issued.permit.proofDigest);
  assert.equal(proofPackage.redemption, null);
  assert.equal(proof.body.destination, 'arrival');
  assert.deepEqual(proof.body.legs.map(({ legId, review }) => [legId, review.site]), [
    ['west', 'border'], ['east', 'arrival'],
  ]);
  ctx.advance(500);
  assert.deepEqual(ctx.issue(), { ...issued, replayed: true });
  assert.throws(() => ctx.issue('issue_1', 7_000), hasProblem('issue_request_conflict', 409));
  assert.throws(() => ctx.issue('issue_2'), hasProblem('active_permit_exists', 409));
  assert.equal(ctx.gateway.audit(ctx.auth['origin-desk'], SHIPMENT, 0, 100).entries
    .filter(({ event }) => event === 'permit_issued').length, 1);
});

test('a forged contradiction cannot revoke a permit, and the first authenticated one revokes it atomically', (t) => {
  const ctx = setup(t);
  ready(ctx);
  const { permit } = ctx.issue();
  const contradictory = ctx.sample(ctx.west, 1, 75_000, { temperature: 13_250 });
  const invalid = { ...contradictory, signature: ctx.messages(ctx.west).samples[1].signature };
  assert.throws(() => ctx.gateway.ingest(invalid), hasProblem('unverified_device', 401));
  assert.equal(ctx.inspect().latestPermit.status, 'active');
  const conflict = ctx.gateway.ingest(contradictory);
  assert.equal(conflict.disposition, 'quarantined');
  assert.equal(conflict.code, 'conflicting_slot');
  assert.equal(ctx.inspect().releaseDisputed, false);
  assert.equal(ctx.inspect().latestPermit.status, 'revoked');
  assert.throws(() => ctx.redeem(permit.id), hasProblem('permit_unavailable', 409, { status: 'revoked' }));

  ctx.restart();
  const historical = ctx.gateway.proof(ctx.auth['arrival-desk'], SHIPMENT, permit.id);
  assert.equal(historical.permit.status, 'revoked');
  assert.equal(historical.proof.digest, permit.proofDigest);
  assert.equal(historical.redemption, null);
  assert.equal(ctx.inspect().legs[0].quarantine.digest, conflict.digest);
  assert.equal(ctx.gateway.ingest(contradictory).originalDisposition, 'quarantined');
  const events = ctx.gateway.audit(ctx.auth['arrival-desk'], SHIPMENT, 0, 25).entries;
  assert.deepEqual(events.slice(-2).map(({ event }) => event), ['leg_quarantined', 'permit_revoked']);
  assert.equal(events.at(-1).facts.permitId, permit.id);
});

test('late conflicting seal disputes an already completed release but preserves the original redemption', (t) => {
  const ctx = setup(t);
  ready(ctx);
  const { permit } = ctx.issue();
  assert.throws(() => ctx.gateway.redeem(ctx.auth['border-desk'], SHIPMENT, permit.id, { requestId: 'bad' }),
    hasProblem('operator_scope_denied', 403));
  const receipt = ctx.redeem(permit.id);
  ctx.advance(10);
  const second = ctx.seal(ctx.east, ctx.messages(ctx.east).samples, { capturedAt: ctx.east.endsAt + 1 });
  const delivery = ctx.gateway.ingest(second);
  assert.equal(delivery.code, 'conflicting_slot');
  const status = ctx.inspect();
  assert.equal(status.operationalState, 'released');
  assert.equal(status.evidenceEligible, false);
  assert.equal(status.releaseDisputed, true);
  assert.equal(status.latestPermit.status, 'redeemed');
  assert.equal(status.releasedPermitId, permit.id);
  assert.deepEqual(ctx.redeem(permit.id), { ...receipt, replayed: true });
  assert.throws(() => ctx.redeem(permit.id, 'another'), hasProblem('permit_already_redeemed', 409));
  assert.throws(() => ctx.gateway.redeem(ctx.auth['relief-desk'], SHIPMENT, permit.id, { requestId: 'redeem_1' }),
    hasProblem('permit_already_redeemed', 409));
  assert.throws(() => ctx.issue('issue_2'), hasProblem('shipment_released', 409));
  const latest = ctx.gateway.audit(ctx.auth['arrival-desk'], SHIPMENT, 0, 100).entries.at(-1);
  assert.equal(latest.event, 'evidence_disputed_after_redemption');
  assert.equal(latest.facts.permitId, permit.id);
});

test('expiration is exclusive at the deadline and a fresh issue has a distinct entitlement', (t) => {
  const ctx = setup(t);
  ready(ctx);
  const first = ctx.issue('first', 1_000).permit;
  ctx.advance(999);
  assert.equal(ctx.inspect().latestPermit.status, 'active');
  ctx.advance(1);
  assert.equal(ctx.inspect().latestPermit.status, 'expired');
  assert.throws(() => ctx.redeem(first.id), hasProblem('permit_unavailable', 409, { status: 'expired' }));
  ctx.restart();
  const second = ctx.issue('second').permit;
  assert.notEqual(second.id, first.id);
  assert.equal(second.proofDigest, first.proofDigest);
  assert.equal(ctx.issue('first', 1_000).permit.finalizedAt, first.expiresAt);
  assert.equal(ctx.redeem(second.id).redemption.site, 'arrival');
  const events = ctx.gateway.audit(ctx.auth['origin-desk'], SHIPMENT, 0, 100).entries;
  assert.equal(events.filter(({ event }) => event === 'permit_expired').length, 1);
  assert.equal(events.filter(({ event }) => event === 'permit_redeemed').length, 1);
});

test('audit paging and leg proof retrieval reveal evidence to authorized route staff only', (t) => {
  const ctx = setup(t);
  const seal = complete(ctx, ctx.west);
  const review = witness(ctx, ctx.west, seal).review;
  const auth = ctx.auth['border-desk'];
  const first = ctx.gateway.canonical(auth, SHIPMENT, 'west', -2, 2);
  assert.equal(first.device, 'probe-a');
  assert.deepEqual(first.window, { startsAt: ctx.west.startsAt, endsAt: ctx.west.endsAt });
  assert.deepEqual(first.evidence.map(({ slot }) => slot), [-1, 0]);
  assert.equal(first.evidence[0].digest, review.sealDigest);
  assert.equal(first.nextCursor, 0);
  const last = ctx.gateway.canonical(auth, SHIPMENT, 'west', first.nextCursor, 2);
  assert.deepEqual(last.evidence.map(({ slot }) => slot), [1, 2]);
  assert.equal(last.nextCursor, null);
  const item = ctx.gateway.evidence(auth, SHIPMENT, 'west', last.evidence[1].digest);
  assert.equal(item.digest, statementDigest(item.statement));
  assert.equal(item.receivedAt, last.evidence[1].receivedAt);
  assert.throws(() => ctx.gateway.evidence(auth, SHIPMENT, 'east', item.digest),
    hasProblem('evidence_not_found', 404));
  assert.throws(() => ctx.gateway.canonical(ctx.auth['other-desk'], SHIPMENT, 'west', -2, 1),
    hasProblem('operator_scope_denied', 403));
  assert.throws(() => ctx.gateway.audit(ctx.auth['relief-desk'], SHIPMENT, 0, 2),
    hasProblem('operator_scope_denied', 403));
  const auditFirst = ctx.gateway.audit(auth, SHIPMENT, 0, 4);
  const auditLast = ctx.gateway.audit(auth, SHIPMENT, auditFirst.nextCursor, 4);
  assert.equal(auditFirst.entries[0].event, 'seal_received');
  assert.equal(auditLast.entries.length, 1);
  assert.equal(auditLast.entries[0].event, 'review_recorded');
  assert.equal(auditLast.nextCursor, null);
});

test('an equivalent registry reopens the ledger but a policy change cannot reinterpret old evidence', (t) => {
  const ctx = setup(t);
  ready(ctx);
  const { permit } = ctx.issue();
  const reordered = structuredClone(ctx.config);
  reordered.operators.reverse();
  reordered.operators[0].capabilities.reverse();
  reordered.devices.reverse();
  reordered.sites.reverse();
  ctx.restart(reordered);
  assert.equal(ctx.inspect().latestPermit.id, permit.id);
  const modified = structuredClone(ctx.config);
  modified.shipments[0].policy.maxGapMs--;
  assert.throws(() => ctx.restart(modified), /registry differs/);
  ctx.restart();
  assert.equal(ctx.redeem(permit.id).permit.proofDigest, permit.proofDigest);
});
