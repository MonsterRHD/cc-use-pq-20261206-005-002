import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { statementDigest } from '../src/wire/envelope.js';
import { sha256 } from '../src/wire/fields.js';
import { receiptDigestOf } from '../src/cross/reception.js';
import { verifyHistoricalEvidence } from '../src/release/verify.js';
import { SHIPMENT } from '../samples/route.js';
import { setup } from './support.js';

const WEST = 'west';
const BORDER = 'border';
const HUB = 'arrival'; // the rear distribution station in the synthetic route

function enableCrossCaps(config) {
  const operators = Object.fromEntries(config.operators.map((operator) => [operator.id, operator]));
  operators['border-desk'].capabilities.push('confirm', 'transfer');
  operators['arrival-desk'].capabilities.push('confirm');
  operators['other-desk'].capabilities.push('confirm');
}

function digestOf(envelope) {
  return statementDigest(envelope.statement);
}

function fiveSamples(ctx) {
  const offsets = [10_000, 38_000, 66_000, 94_000, 122_000];
  const samples = offsets.map((offset, seq) => ctx.sample(ctx.west, seq, offset));
  return { samples, seal: ctx.seal(ctx.west, samples) };
}

function receiptFingerprint(receipt) {
  return receiptDigestOf({
    receiptId: receipt.receiptId,
    shipment: SHIPMENT,
    leg: WEST,
    site: receipt.site,
    digest: receipt.digest,
    slot: receipt.slot,
    issuedAt: receipt.issuedAt,
    scopeFrom: receipt.scope.seqFrom,
    scopeThrough: receipt.scope.seqThrough,
    includeSeal: receipt.scope.includeSeal,
  });
}

test('two stations durably confirm overlapping and unique samples; merge keeps one sample with both receipt sources', (t) => {
  const ctx = setup(t, { adjust: enableCrossCaps });
  const borderAuth = ctx.auth['border-desk'];
  const hubAuth = ctx.auth['arrival-desk'];
  const originAuth = ctx.auth['origin-desk'];
  const { samples, seal } = fiveSamples(ctx);
  const allDigests = [seal, ...samples].map(digestOf);

  // Border is the route arrival station and holds the default whole-leg scope.
  const borderInputs = [seal, samples[0], samples[1], samples[2]];
  const borderReceipts = borderInputs.map((message) => {
    const result = ctx.gateway.stationIngest(borderAuth, BORDER, message);
    assert.equal(result.disposition, 'stored');
    assert.ok(result.receipt?.receiptId, 'border must receive a durable release receipt');
    assert.equal(result.receipt.receiptDigest, receiptFingerprint(result.receipt));
    return result.receipt;
  });
  assert.deepEqual(borderReceipts.map((receipt) => receipt.slot), [-1, 0, 1, 2]);

  // The rear station is assigned a concurrent reception range (overlap at seq 2
  // and at the seal), so it can confirm its own genuinely stored copies too.
  const grant = ctx.gateway.grantAuthority(borderAuth, SHIPMENT, WEST, {
    requestId: 'grant-hub-range', site: HUB, seqFrom: 2, seqThrough: 4, includeSeal: true, note: '',
  });
  assert.equal(grant.replayed, false);
  assert.equal(grant.grant.site, HUB);
  ctx.advance(5_000);

  const hubInputs = [seal, samples[2], samples[3], samples[4]];
  const hubReceipts = hubInputs.map((message) => {
    const result = ctx.gateway.stationIngest(hubAuth, HUB, message);
    assert.ok(result.receipt, 'hub must receive receipts inside its granted range');
    return result.receipt;
  });
  assert.deepEqual(hubReceipts.map((receipt) => receipt.slot), [-1, 2, 3, 4]);

  // Device reconciliation only ever returns issued durable receipts.
  const borderAck = ctx.gateway.stationAck(BORDER, { requestId: 'ack-border', digests: allDigests });
  assert.equal(borderAck.receipts.length, 4);
  assert.deepEqual(borderAck.unconfirmed.map((item) => item.digest).sort(),
    [digestOf(samples[3]), digestOf(samples[4])].sort());
  const hubAck = ctx.gateway.stationAck(HUB, { requestId: 'ack-hub', digests: allDigests });
  assert.equal(hubAck.receipts.length, 4);
  assert.deepEqual(hubAck.unconfirmed.map((item) => item.digest).sort(),
    [digestOf(samples[0]), digestOf(samples[1])].sort());

  // An out-of-scope site stores the material but never gets a cache receipt.
  const outsider = ctx.gateway.stationIngest(ctx.auth['other-desk'], 'other', samples[0]);
  assert.equal(outsider.disposition, 'stored');
  assert.equal(outsider.receipt, null);
  assert.equal(outsider.reason, 'outside_confirmation_scope');
  assert.equal(outsider.authority.holder, BORDER);
  assert.equal(ctx.gateway.stationAck('other', { digests: [digestOf(samples[0])] }).receipts.length, 0);

  // A forged/altered message is rejected before any durable station row.
  const altered = structuredClone(samples[0]);
  altered.statement.payload.temperatureMilliC += 1;
  assert.throws(() => ctx.gateway.stationIngest(borderAuth, BORDER, altered),
    (error) => error.code === 'unverified_device' && error.status === 401);
  const borderPage = ctx.gateway.stationReceipts(borderAuth, BORDER, 0, 100);
  assert.equal(borderPage.receipts.length, 4);

  // Merge the station stores: six distinct signed contents; the shared seal and
  // seq-2 between border/hub plus the outsider's seq-0 replay are duplicates.
  const merged = ctx.gateway.mergeLeg(originAuth, SHIPMENT, WEST);
  assert.equal(merged.conflict, null);
  assert.equal(merged.adopted.length, 6);
  assert.equal(merged.duplicates, 3);
  assert.equal(merged.totalStationMessages, 9);
  assert.deepEqual(merged.evaluation.reasons, ['awaiting_review']);

  // The center keeps exactly one canonical sample per slot ...
  const page = ctx.gateway.canonical(originAuth, SHIPMENT, WEST, -2, 20);
  assert.deepEqual(page.evidence.map((item) => item.slot), [-1, 0, 1, 2, 3, 4]);
  assert.equal(new Set(page.evidence.map((item) => item.digest)).size, 6);

  // ... while both receipt sources remain attached to the shared contents.
  const reception = ctx.gateway.legReception(originAuth, SHIPMENT, WEST);
  const borderSlots = Object.fromEntries(
    reception.stations.find((station) => station.site === BORDER).receipts.map((r) => [r.slot, r.receiptId]));
  const hubSlots = Object.fromEntries(
    reception.stations.find((station) => station.site === HUB).receipts.map((r) => [r.slot, r.receiptId]));
  assert.ok(borderSlots[2] && hubSlots[2] && borderSlots[2] !== hubSlots[2]);
  assert.ok(borderSlots[-1] && hubSlots[-1] && borderSlots[-1] !== hubSlots[-1]);
  assert.equal(reception.gaps.length, 0);
  assert.equal(reception.unmergedReceipts.length, 0);

  // Receipts survive a full gateway restart and remain the same durable records.
  ctx.restart();
  const restartedAck = ctx.gateway.stationAck(BORDER, { digests: allDigests });
  assert.deepEqual(restartedAck.receipts.map((r) => r.receiptId).sort(),
    borderReceipts.map((r) => r.receiptId).sort());
  const restartedHub = ctx.gateway.stationReceipts(hubAuth, HUB, 0, 100);
  assert.equal(restartedHub.receipts.length, 4);
  assert.equal(ctx.gateway.legReception(originAuth, SHIPMENT, WEST).merged.sampleCount, 5);
});

test('a mid-route transfer preserves old receipt provenance and blocks new old-station confirmations', (t) => {
  const ctx = setup(t, { adjust: enableCrossCaps });
  const borderAuth = ctx.auth['border-desk'];
  const hubAuth = ctx.auth['arrival-desk'];
  const originAuth = ctx.auth['origin-desk'];
  const offsets = [10_000, 40_000, 70_000, 100_000];
  const samples = offsets.map((offset, seq) => ctx.sample(ctx.west, seq, offset));
  const seal = ctx.seal(ctx.west, samples);

  const sealReceipt = ctx.gateway.stationIngest(borderAuth, BORDER, seal).receipt;
  const s0Receipt = ctx.gateway.stationIngest(borderAuth, BORDER, samples[0]).receipt;
  const s1Receipt = ctx.gateway.stationIngest(borderAuth, BORDER, samples[1]).receipt;
  assert.equal(sealReceipt.site, BORDER);
  assert.equal(s0Receipt.issuedAt, s1Receipt.issuedAt);

  ctx.advance(1_000);
  const transferBody = {
    requestId: 'xfer-west-range-2-3', fromSite: BORDER, toSite: HUB,
    seqFrom: 2, seqThrough: 3, includeSeal: false, note: 'border stop handover',
  };
  const transferred = ctx.gateway.transferAuthority(borderAuth, SHIPMENT, WEST, transferBody);
  assert.equal(transferred.replayed, false);
  assert.equal(transferred.transfer.fromSite, BORDER);
  assert.equal(transferred.transfer.toSite, HUB);
  assert.equal(transferred.transfer.includeSeal, false);
  assert.equal(transferred.grant.origin, 'transfer');

  // Same request retries read back the original transfer.
  const replay = ctx.gateway.transferAuthority(borderAuth, SHIPMENT, WEST, transferBody);
  assert.equal(replay.replayed, true);
  assert.equal(replay.transfer.id, transferred.transfer.id);
  assert.throws(() => ctx.gateway.transferAuthority(borderAuth, SHIPMENT, WEST,
    { ...transferBody, toSite: BORDER }),
    (error) => error.code === 'transfer_request_conflict' && error.status === 409);

  // The source station must actually hold the scope it hands over.
  assert.throws(() => ctx.gateway.transferAuthority(originAuth, SHIPMENT, WEST, {
    requestId: 'xfer-not-held', fromSite: HUB, toSite: BORDER, seqFrom: 0, seqThrough: 1, note: '',
  }), (error) => error.code === 'transfer_scope_not_held' && error.status === 409);

  // A station without transfer authority at a route site is refused.
  assert.throws(() => ctx.gateway.transferAuthority(hubAuth, SHIPMENT, WEST, {
    requestId: 'xfer-by-hub', fromSite: BORDER, toSite: HUB, seqFrom: 0, seqThrough: 3, note: '',
  }), (error) => error.code === 'operator_scope_denied' && error.status === 403);

  ctx.advance(1_000);
  // After the handover the old station relays a genuinely stored late sample:
  // the material is kept ...
  const lateAtBorder = ctx.gateway.stationIngest(borderAuth, BORDER, samples[2]);
  assert.equal(lateAtBorder.disposition, 'stored');
  assert.equal(lateAtBorder.receipt, null);
  assert.equal(lateAtBorder.reason, 'outside_confirmation_scope');
  assert.equal(lateAtBorder.authority.holder, HUB);

  // ... while the new responsible station confirms the same signed content.
  const hubS2 = ctx.gateway.stationIngest(hubAuth, HUB, samples[2]);
  assert.ok(hubS2.receipt);
  assert.equal(hubS2.receipt.site, HUB);
  const hubS3 = ctx.gateway.stationIngest(hubAuth, HUB, samples[3]);
  assert.ok(hubS3.receipt);

  // Replaying an old message at the old station returns its ORIGINAL pre-transfer
  // receipt, still attributable to the original responsible station.
  const oldReplay = ctx.gateway.stationIngest(borderAuth, BORDER, samples[0]);
  assert.equal(oldReplay.disposition, 'duplicate');
  assert.equal(oldReplay.receipt.receiptId, s0Receipt.receiptId);
  assert.equal(oldReplay.receipt.site, BORDER);
  assert.equal(oldReplay.receipt.issuedAt, s0Receipt.issuedAt);

  const timeline = ctx.gateway.authority(originAuth, SHIPMENT, WEST);
  assert.equal(timeline.transfers.length, 1);
  assert.ok(timeline.grants.some((grant) => grant.origin === 'transfer' && grant.site === HUB));

  const merged = ctx.gateway.mergeLeg(originAuth, SHIPMENT, WEST);
  assert.equal(merged.conflict, null);
  assert.equal(merged.adopted.length, 5);
  assert.equal(merged.duplicates, 1);
  const reception = ctx.gateway.legReception(originAuth, SHIPMENT, WEST);
  assert.deepEqual(reception.gaps, []);
  assert.equal(reception.stations.find((s) => s.site === BORDER).receiptCount, 3);
  assert.equal(reception.stations.find((s) => s.site === HUB).receiptCount, 2);
});

test('same-slot contradiction across stations quarantines a complete-looking leg and revokes its permit', (t) => {
  const ctx = setup(t, { adjust: enableCrossCaps });
  const borderAuth = ctx.auth['border-desk'];
  const hubAuth = ctx.auth['arrival-desk'];
  const originAuth = ctx.auth['origin-desk'];

  const setA = ctx.messages(ctx.west); // seq 0,1,2 with canonical matching seal
  const s1b = ctx.sample(ctx.west, 1, 75_000, { temperature: 13_250 });
  const borderLocal = { requestId: 'lw-border-conflict', sealDigest: digestOf(setA.seal),
    decision: 'approve', note: '断线时口岸本地封签核验' };

  // Border stores its complete local view and witnesses it while disconnected.
  for (const message of [setA.seal, ...setA.samples]) {
    assert.ok(ctx.gateway.stationIngest(borderAuth, BORDER, message).receipt);
  }
  const local = ctx.gateway.localReview(borderAuth, SHIPMENT, WEST, borderLocal);
  assert.equal(local.witness.sufficiency.verdict, 'insufficient');
  assert.ok(local.witness.sufficiency.reasons.includes('awaiting_merged_seal'));

  // First merge of the border view makes the witness sufficient; adopt it so
  // the shipment can be released exactly as in the normal pipeline.
  const firstMerge = ctx.gateway.mergeLeg(originAuth, SHIPMENT, WEST);
  assert.equal(firstMerge.conflict, null);
  const readyWitness = ctx.gateway.localReviewStatus(originAuth, SHIPMENT, WEST, local.witness.id);
  assert.equal(readyWitness.sufficiency.sufficient, true, JSON.stringify(readyWitness.sufficiency.reasons));
  const adopted = ctx.gateway.adoptLocalReview(borderAuth, SHIPMENT, WEST, local.witness.id);
  assert.equal(adopted.replayed, false);
  assert.equal(adopted.review.site, BORDER);

  // Complete the parallel east leg the legacy way and issue.
  const east = ctx.messages(ctx.east);
  for (const message of [east.seal, ...east.samples.toReversed()]) ctx.gateway.ingest(message);
  ctx.gateway.review(ctx.auth['arrival-desk'], SHIPMENT, 'east', {
    requestId: 'rev-east-conflict', sealDigest: digestOf(east.seal), decision: 'approve', note: '',
  });
  const issued = ctx.issue('cross-conflict-issue', 60_000);
  assert.equal(issued.permit.status, 'active');
  const permitId = issued.permit.id;

  // The rear station has a complete sequence too, but its slot 1 carries
  // different signed content (and it shares the seal/s0/s2).
  ctx.gateway.grantAuthority(borderAuth, SHIPMENT, WEST, {
    requestId: 'grant-hub-conflict', site: HUB, seqFrom: 0, seqThrough: 2, includeSeal: true, note: '',
  });
  ctx.advance(10_000);
  for (const message of [setA.seal, setA.samples[0], s1b, setA.samples[2]]) {
    const result = ctx.gateway.stationIngest(hubAuth, HUB, message);
    assert.ok(result.receipt, 'each hub message was valid and in granted scope');
  }

  const conflictMerge = ctx.gateway.mergeLeg(originAuth, SHIPMENT, WEST);
  assert.equal(conflictMerge.conflict.code, 'cross_station_slot_conflict');
  assert.equal(conflictMerge.conflict.slot, 1);
  assert.equal(conflictMerge.conflict.otherDigest, digestOf(setA.samples[1]));
  assert.deepEqual(conflictMerge.conflict.incomingSources.map((s) => s.site), [HUB]);
  assert.deepEqual(conflictMerge.conflict.existingSources.map((s) => s.site), [BORDER]);

  const status = ctx.inspect();
  const west = status.legs[0];
  assert.equal(west.quarantine.code, 'cross_station_slot_conflict');
  assert.ok(west.reasons.includes('cross_station_slot_conflict'));
  assert.equal(west.eligible, false);
  assert.equal(status.latestPermit.status, 'revoked');
  assert.throws(() => ctx.issue('another-issue'),
    (error) => error.code === 'shipment_on_hold' &&
      error.properties.blockers[0].reasons.includes('cross_station_slot_conflict'));
  assert.throws(() => ctx.redeem(permitId),
    (error) => error.code === 'permit_unavailable' && error.properties.status === 'revoked');

  // The original border witness is now explained as NOT sufficient for release
  // on the merged contradictory view.
  const afterMerge = ctx.gateway.localReviewStatus(originAuth, SHIPMENT, WEST, local.witness.id);
  assert.equal(afterMerge.sufficiency.verdict, 'insufficient');
  assert.ok(afterMerge.sufficiency.reasons.includes('cross_station_slot_conflict'));
  assert.match(afterMerge.sufficiency.explanation, /cross_station_slot_conflict/);

  // The dispute and the atomic revocation survive restart.
  ctx.restart();
  const restarted = ctx.inspect();
  assert.equal(restarted.legs[0].quarantine.code, 'cross_station_slot_conflict');
  assert.equal(restarted.latestPermit.status, 'revoked');
  const audit = ctx.gateway.audit(ctx.auth['arrival-desk'], SHIPMENT, 0, 200).entries;
  const quarantined = audit.filter((entry) => entry.event === 'leg_quarantined').at(-1);
  assert.equal(quarantined.facts.code, 'cross_station_slot_conflict');
  assert.equal(quarantined.facts.merge, true);
  assert.ok(audit.find((entry) => entry.event === 'permit_revoked' && entry.facts.permitId === permitId));
});

test('a disconnected border witness becomes sufficient after merge and the merged proof passes offline verification', (t) => {
  const ctx = setup(t, { adjust: enableCrossCaps });
  const borderAuth = ctx.auth['border-desk'];
  const hubAuth = ctx.auth['arrival-desk'];
  const originAuth = ctx.auth['origin-desk'];
  const arrivalAuth = ctx.auth['arrival-desk'];
  const { samples, seal } = fiveSamples(ctx);

  ctx.gateway.grantAuthority(borderAuth, SHIPMENT, WEST, {
    requestId: 'grant-hub-witness', site: HUB, seqFrom: 2, seqThrough: 4, includeSeal: true, note: '',
  });
  for (const message of [seal, samples[0], samples[1], samples[2]]) {
    ctx.gateway.stationIngest(borderAuth, BORDER, message);
  }
  const recorded = ctx.gateway.localReview(borderAuth, SHIPMENT, WEST, {
    requestId: 'lw-border-release', sealDigest: digestOf(seal), decision: 'approve',
    note: '断线期间口岸现场封签核验',
  });
  assert.equal(recorded.witness.snapshot.length, 4);
  assert.equal(recorded.witness.sufficiency.sufficient, false);
  assert.throws(() => ctx.gateway.localReview(borderAuth, SHIPMENT, WEST, {
    requestId: 'lw-hold-no-note', sealDigest: digestOf(seal), decision: 'hold', note: '   ',
  }), (error) => error.code === 'invalid_input' && error.status === 400);

  ctx.advance(5_000);
  for (const message of [seal, samples[2], samples[3], samples[4]]) {
    ctx.gateway.stationIngest(hubAuth, HUB, message);
  }
  ctx.gateway.mergeLeg(originAuth, SHIPMENT, WEST);
  const verdict = ctx.gateway.localReviewStatus(originAuth, SHIPMENT, WEST, recorded.witness.id);
  assert.equal(verdict.sufficiency.sufficient, true, JSON.stringify(verdict.sufficiency.reasons));
  assert.equal(verdict.sufficiency.mergedSealDigest, digestOf(seal));

  const adopt = ctx.gateway.adoptLocalReview(borderAuth, SHIPMENT, WEST, recorded.witness.id);
  assert.equal(adopt.replayed, false);
  assert.equal(adopt.review.requestId, 'lw-border-release');
  assert.equal(adopt.review.site, BORDER);
  assert.equal(ctx.gateway.adoptLocalReview(borderAuth, SHIPMENT, WEST, recorded.witness.id).replayed, true);

  const east = ctx.messages(ctx.east);
  for (const message of [east.seal, ...east.samples.toReversed()]) ctx.gateway.ingest(message);
  ctx.gateway.review(arrivalAuth, SHIPMENT, 'east', {
    requestId: 'rev-east-witness', sealDigest: digestOf(east.seal), decision: 'approve', note: '',
  });
  const issued = ctx.issue('witness-release', 60_000);

  const proofPackage = ctx.gateway.proof(arrivalAuth, SHIPMENT, issued.permit.id);
  const evidence = Object.fromEntries([ctx.west, ctx.east].map((leg) =>
    [leg.id, ctx.gateway.canonical(arrivalAuth, SHIPMENT, leg.id, -2, 20).evidence]));
  const bundle = { permit: proofPackage.permit, proof: proofPackage.proof, evidence };
  const verified = verifyHistoricalEvidence(ctx.config, bundle);
  assert.deepEqual(verified, {
    shipmentId: SHIPMENT, proofDigest: issued.permit.proofDigest, verifiedLegs: 2,
  });

  const redeemed = ctx.redeem(issued.permit.id, 'redeem-after-cross-merge');
  assert.equal(redeemed.permit.status, 'redeemed');
  assert.equal(redeemed.redemption.site, 'arrival');
});

test('coverage report names the missing segments and the receipt-owning station responsible for backfill', (t) => {
  const ctx = setup(t, { adjust: enableCrossCaps });
  const borderAuth = ctx.auth['border-desk'];
  const hubAuth = ctx.auth['arrival-desk'];
  const originAuth = ctx.auth['origin-desk'];
  const { samples, seal } = fiveSamples(ctx);

  ctx.gateway.grantAuthority(borderAuth, SHIPMENT, WEST, {
    requestId: 'grant-hub-coverage', site: HUB, seqFrom: 2, seqThrough: 4, includeSeal: true, note: '',
  });
  for (const message of [seal, samples[0], samples[1], samples[2]]) {
    ctx.gateway.stationIngest(borderAuth, BORDER, message);
  }
  ctx.advance(3_000);
  for (const message of [seal, samples[2], samples[3], samples[4]]) {
    ctx.gateway.stationIngest(hubAuth, HUB, message);
  }

  // Center has not merged yet: the whole declared range is missing canonically,
  // but every slot already has durable station copies and cache-release receipts.
  const coverage = ctx.gateway.shipmentReception(originAuth, SHIPMENT);
  const west = coverage.legs[0];
  assert.equal(west.coverage.source, 'station_seal');
  assert.equal(west.coverage.expectedCount, 5);
  assert.deepEqual(west.gaps, [{ from: 0, through: 4 }]);
  assert.equal(west.unmergedReceipts.length, 8);

  const bySlot = new Map();
  for (const group of west.backfill) {
    for (const entry of group.entries) bySlot.set(entry.slot, entry);
  }
  assert.equal(bySlot.get(0).responsibleSite, BORDER);
  assert.equal(bySlot.get(0).deviceCacheCleared, true);
  assert.equal(bySlot.get(0).action, 'station_relay_receipted_copy');
  assert.ok(bySlot.get(0).receipts[0].receiptId);
  assert.equal(bySlot.get(1).responsibleSite, BORDER);
  assert.equal(bySlot.get(3).responsibleSite, HUB);
  assert.equal(bySlot.get(3).deviceCacheCleared, true);
  assert.equal(bySlot.get(4).responsibleSite, HUB);
  assert.deepEqual(bySlot.get(2).holdingSites.sort(), [HUB, BORDER].sort());
  assert.equal(bySlot.get(2).receipts.length, 2);

  // The shipment-level report surfaces the same responsibility list.
  const westOwners = coverage.backfillOwners.filter((entry) => entry.legId === WEST);
  assert.equal(westOwners.length, 5);
  assert.deepEqual([...new Set(westOwners.map((entry) => entry.responsibleSite))].sort(),
    [HUB, BORDER].sort());
  assert.ok(coverage.missingEvidenceLegs.some((entry) => entry.legId === WEST));

  // Once the link recovers and the merge runs, the gaps and backfill duties clear.
  ctx.gateway.mergeLeg(originAuth, SHIPMENT, WEST);
  const recovered = ctx.gateway.shipmentReception(originAuth, SHIPMENT);
  const recoveredWest = recovered.legs[0];
  assert.deepEqual(recoveredWest.gaps, []);
  assert.equal(recoveredWest.backfill.length, 0);
  assert.equal(recoveredWest.unmergedReceipts.length, 0);
  assert.equal(recoveredWest.merged.eligible, false); // still awaiting the formal witness
  assert.deepEqual(recoveredWest.merged.reasons, ['awaiting_review']);
});

test('a brand-new confirming station can be registered in the route registry and receive scoped receipts', (t) => {
  const hubToken = 'Bearer ' + randomBytes(24).toString('base64url');
  const hubRaw = hubToken.slice(7);
  const ctx = setup(t, {
    adjust(config) {
      config.sites.push('hub');
      config.operators.push({
        id: 'hub-desk', site: 'hub', capabilities: ['confirm', 'witness', 'inspect'],
        tokenHash: sha256(hubRaw),
      });
    },
  });
  const { samples, seal } = ctx.messages(ctx.west);
  const grant = ctx.gateway.grantAuthority(ctx.auth['origin-desk'], SHIPMENT, WEST, {
    requestId: 'grant-new-hub', site: 'hub', seqFrom: 0, seqThrough: 2, includeSeal: true, note: '',
  });
  assert.equal(grant.grant.site, 'hub');
  for (const message of [seal, ...samples]) {
    const result = ctx.gateway.stationIngest(hubToken, 'hub', message);
    assert.ok(result.receipt);
    assert.equal(result.receipt.site, 'hub');
  }
  assert.equal(ctx.gateway.stationAck('hub', { digests: [digestOf(seal), ...samples.map(digestOf)] }).receipts.length, 4);
});

test('transfer-only managers and confirm-only station clerks work without unrelated capabilities', (t) => {
  const controlToken = 'Bearer ' + randomBytes(24).toString('base64url');
  const clerkToken = 'Bearer ' + randomBytes(24).toString('base64url');
  const ctx = setup(t, {
    adjust(config) {
      config.operators.push({
        id: 'control-desk', site: 'border', capabilities: ['transfer'],
        tokenHash: sha256(controlToken.slice(7)),
      });
      config.operators.push({
        id: 'clerk-desk', site: 'arrival', capabilities: ['confirm'],
        tokenHash: sha256(clerkToken.slice(7)),
      });
    },
  });
  const { samples, seal } = ctx.messages(ctx.west);
  const transfer = ctx.gateway.transferAuthority(controlToken, SHIPMENT, WEST, {
    requestId: 'xfer-control-only', fromSite: BORDER, toSite: HUB,
    seqFrom: 0, seqThrough: 2, includeSeal: true, note: '',
  });
  assert.equal(transfer.replayed, false);
  assert.equal(transfer.transfer.toSite, HUB);

  // The confirm-only clerk is authenticated solely by the station credential.
  for (const message of [seal, ...samples]) {
    const result = ctx.gateway.stationIngest(clerkToken, HUB, message);
    assert.ok(result.receipt);
    assert.equal(result.receipt.site, HUB);
  }
  const ack = ctx.gateway.stationAck(HUB, { digests: [seal, ...samples].map(digestOf) });
  assert.equal(ack.receipts.length, 4);

  // The transfer-only operator cannot read staff evidence views.
  assert.throws(() => ctx.gateway.authority(controlToken, SHIPMENT, WEST),
    (error) => error.code === 'operator_scope_denied' && error.status === 403);
  // The clerk cannot manage authority.
  assert.throws(() => ctx.gateway.transferAuthority(clerkToken, SHIPMENT, WEST, {
    requestId: 'xfer-clerk-bad', toSite: BORDER, note: '',
  }), (error) => error.code === 'operator_auth_required' || error.code === 'operator_scope_denied');
});
