import { randomUUID } from 'node:crypto';
import { Problem, hexDigest, identifier, malformed, record, selection, sha256 } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { reviewView } from '../chain/attestation.js';
import { evaluateLocalWitness } from './merge.js';

function localReviewFields(value) {
  record(value, ['requestId', 'sealDigest', 'decision', 'note'], 'local review');
  if (typeof value.note !== 'string' || value.note.length > 240 || /[\p{Cc}\p{Cs}]/u.test(value.note)) {
    malformed('review note must be at most 240 characters without control characters');
  }
  const decision = selection(value.decision, ['approve', 'hold'], 'review.decision');
  if (decision === 'hold' && !value.note.trim()) {
    malformed('a hold requires a reason');
  }
  return {
    requestId: identifier(value.requestId, 'review.requestId'),
    sealDigest: hexDigest(value.sealDigest, 'review.sealDigest'),
    decision,
    note: value.note,
  };
}

export function localWitnessView(row, sufficiency = null) {
  if (!row) return null;
  return {
    id: row.id,
    requestId: row.request_id,
    shipmentId: row.shipment,
    legId: row.leg,
    operator: row.operator,
    site: row.site,
    sealDigest: row.seal_digest,
    decision: row.decision,
    note: row.note,
    recordedAt: row.recorded_at,
    snapshot: JSON.parse(row.snapshot),
    viewHash: row.view_hash,
    adoptedAt: row.adopted_at ?? null,
    ...(sufficiency ? { sufficiency } : {}),
  };
}

/**
 * Record a witness statement made during a link outage against evidence that is
 * durably visible at the witnessing station. Unlike the formal review endpoint
 * this does not require the center-merged leg to be complete yet; the snapshot
 * binds the statement to exactly the local messages the witness could see.
 */
export function recordLocalWitness(ledger, registry, shipment, leg, operator, payload, now) {
  if (!shipment.legsById.has(leg.id)) {
    throw new Problem(404, 'leg_not_found', 'shipment leg was not found');
  }
  requireCapability(operator, 'witness', new Set([leg.to]));
  const proposed = localReviewFields(payload);
  return ledger.write(() => {
    const existing = ledger.localWitnessByRequest(shipment.id, leg.id, proposed.requestId);
    if (existing) {
      const same = existing.operator === operator.id && existing.site === operator.site &&
        existing.seal_digest === proposed.sealDigest && existing.decision === proposed.decision &&
        existing.note === proposed.note;
      if (!same) {
        throw new Problem(409, 'local_review_request_conflict',
          'the request ID is bound to a different local witness statement');
      }
      const sufficiency = evaluateLocalWitness(ledger, registry, shipment, leg, existing);
      return { replayed: true, witness: localWitnessView(existing, sufficiency) };
    }
    if (now < leg.endsAt) {
      throw new Problem(409, 'review_before_arrival',
        'the leg observation window must end before the arrival witness');
    }
    const visible = ledger.stationMessagesForSite(shipment.id, leg.id, operator.site);
    const citedSeal = visible.find((row) => row.digest === proposed.sealDigest && row.slot === -1);
    if (!citedSeal) {
      throw new Problem(409, 'local_seal_not_visible',
        'the cited seal is not part of the durable evidence stored at this station', {
          site: operator.site,
          sealDigest: proposed.sealDigest,
        });
    }
    const snapshot = visible.map((row) => ({
      digest: row.digest,
      slot: row.slot,
      receivedAt: row.received_at,
    }));
    const viewHash = sha256(JSON.stringify(snapshot));
    const row = ledger.saveLocalWitness({
      id: 'lw-' + randomUUID(),
      shipment: shipment.id,
      leg: leg.id,
      requestId: proposed.requestId,
      operator: operator.id,
      site: operator.site,
      sealDigest: proposed.sealDigest,
      decision: proposed.decision,
      note: proposed.note,
      recordedAt: now,
      snapshot,
      viewHash,
    });
    ledger.appendAudit(shipment.id, 'station_local_witness_recorded', operator.id, now, {
      legId: leg.id,
      requestId: proposed.requestId,
      sealDigest: proposed.sealDigest,
      decision: proposed.decision,
      site: operator.site,
      snapshotCount: snapshot.length,
      viewHash,
    });
    const sufficiency = evaluateLocalWitness(ledger, registry, shipment, leg, row);
    return { replayed: false, witness: localWitnessView(row, sufficiency) };
  });
}

export function listLocalWitnesses(ledger, registry, shipment, leg) {
  const rows = ledger.localWitnessesForLeg(shipment.id, leg.id);
  return {
    legId: leg.id,
    witnesses: rows.map((row) => localWitnessView(row, evaluateLocalWitness(ledger, registry, shipment, leg, row))),
  };
}

export function getLocalWitness(ledger, registry, shipment, leg, witnessId) {
  const row = ledger.localWitness(witnessId);
  if (!row || row.shipment !== shipment.id || row.leg !== leg.id) {
    throw new Problem(404, 'local_witness_not_found', 'the station-local witness was not found');
  }
  return localWitnessView(row, evaluateLocalWitness(ledger, registry, shipment, leg, row));
}

/**
 * Promote a sufficient offline witness into the immutable formal review that
 * the permit proof and the offline verifier consume. The formal review is
 * timestamped at adoption (when the center applies the merged view); the
 * original witness time and snapshot remain on the local witness record and in
 * the audit trail.
 */
export function adoptLocalWitness(ledger, registry, shipment, leg, operator, witnessId, now) {
  requireCapability(operator, 'witness', new Set([leg.to]));
  return ledger.write(() => {
    const row = ledger.localWitness(witnessId);
    if (!row || row.shipment !== shipment.id || row.leg !== leg.id) {
      throw new Problem(404, 'local_witness_not_found', 'the station-local witness was not found');
    }
    const verdict = evaluateLocalWitness(ledger, registry, shipment, leg, row);
    if (!verdict.sufficient) {
      throw new Problem(409, 'local_witness_insufficient',
        'the original station witness does not support release on the merged view', {
          reasons: verdict.reasons,
          explanation: verdict.explanation,
        });
    }
    const existing = ledger.review(shipment.id, leg.id);
    if (existing) {
      if (existing.seal_digest !== row.seal_digest || existing.decision !== 'approve') {
        throw new Problem(409, 'review_already_recorded',
          'a different formal witness decision is already fixed for this leg');
      }
      ledger.markLocalWitnessAdopted(row.id, existing.recorded_at);
      return {
        replayed: true,
        review: reviewView(existing),
        witness: getLocalWitness(ledger, registry, shipment, leg, row.id),
      };
    }
    const review = ledger.saveReview(shipment.id, leg.id, {
      requestId: row.request_id,
      operator: row.operator,
      site: row.site,
      sealDigest: row.seal_digest,
      decision: 'approve',
      note: row.note,
      recordedAt: now,
    });
    ledger.markLocalWitnessAdopted(row.id, now);
    ledger.appendAudit(shipment.id, 'station_witness_adopted', operator.id, now, {
      legId: leg.id,
      localWitnessId: row.id,
      requestId: row.request_id,
      originalRecordedAt: row.recorded_at,
      sealDigest: row.seal_digest,
    });
    return {
      replayed: false,
      review: reviewView(review),
      witness: localWitnessView(ledger.localWitness(row.id), verdict),
    };
  });
}
