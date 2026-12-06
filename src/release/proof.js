import { MAX_SAMPLES } from '../wire/envelope.js';
import { hexDigest, Problem, sha256 } from '../wire/fields.js';
import { reviewView } from '../chain/attestation.js';

const PROOF_VERSION = 'coldchain.release-proof.v1';

export function captureProof(shipment, assessment) {
  const legs = assessment.evaluations.map((evaluation) => ({
    legId: evaluation.legId,
    sealDigest: evaluation.evidence.sealDigest,
    manifest: evaluation.evidence.actualManifest,
    sampleCount: evaluation.evidence.sampleCount,
    conditions: evaluation.conditions,
    review: reviewView(evaluation.review),
  }));
  const body = {
    version: PROOF_VERSION,
    shipmentId: shipment.id,
    origin: shipment.origin,
    destination: shipment.destination,
    policy: shipment.policy,
    legs,
  };
  return {
    digest: sha256(JSON.stringify(body)),
    body,
  };
}

function evidenceView(row) {
  return {
    digest: row.digest,
    slot: row.slot,
    receivedAt: row.received_at,
    ...JSON.parse(row.wire),
  };
}

export function readEvidence(ledger, shipment, legId, digest) {
  if (!shipment.legsById.has(legId)) {
    throw new Problem(404, 'leg_not_found', 'shipment leg was not found');
  }
  const row = ledger.signedEvidence(shipment.id, legId, hexDigest(digest, 'evidence digest'));
  if (!row) {
    throw new Problem(404, 'evidence_not_found', 'signed evidence was not found on this leg');
  }
  return {
    ...evidenceView(row),
    category: row.category,
  };
}

export function canonicalEvidence(ledger, shipment, legId, cursor, limit) {
  const leg = shipment.legsById.get(legId);
  if (!leg) {
    throw new Problem(404, 'leg_not_found', 'shipment leg was not found');
  }
  const rows = ledger.canonicalThrough(shipment.id, legId, cursor + 1, MAX_SAMPLES - 1, limit + 1);
  const page = rows.slice(0, limit);
  return {
    device: leg.deviceId,
    window: { startsAt: leg.startsAt, endsAt: leg.endsAt },
    evidence: page.map(evidenceView),
    nextCursor: rows.length > limit ? page.at(-1).slot : null,
  };
}

export function auditPage(ledger, shipment, cursor, limit) {
  const rows = ledger.auditAfter(shipment.id, cursor, limit + 1);
  const page = rows.slice(0, limit);
  return {
    entries: page.map((row) => ({
      id: row.id,
      event: row.event,
      actor: row.actor,
      at: row.at,
      facts: JSON.parse(row.facts),
    })),
    nextCursor: rows.length > limit ? page.at(-1).id : null,
  };
}
