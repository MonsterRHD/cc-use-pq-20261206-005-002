import { conflict, hexDigest, identifier, malformed, record, selection, Problem } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { evaluateLeg } from './observations.js';

function reviewFields(value) {
  record(value, ['requestId', 'sealDigest', 'decision', 'note'], 'review');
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

export function reviewView(review) {
  if (!review) return null;
  return {
    requestId: review.request_id,
    operator: review.operator,
    site: review.site,
    sealDigest: review.seal_digest,
    decision: review.decision,
    note: review.note,
    recordedAt: review.recorded_at,
  };
}

export function recordReview(ledger, shipment, legId, operator, payload, now) {
  const leg = shipment.legsById.get(legId);
  if (!leg) {
    throw new Problem(404, 'leg_not_found', 'shipment leg was not found');
  }
  requireCapability(operator, 'witness', new Set([leg.to]));
  const proposed = reviewFields(payload);
  return ledger.write(() => {
    const existing = reviewView(ledger.review(shipment.id, leg.id));
    if (existing) {
      if (existing.requestId === proposed.requestId && existing.operator === operator.id &&
          existing.sealDigest === proposed.sealDigest && existing.decision === proposed.decision &&
          existing.note === proposed.note) {
        return { replayed: true, review: existing };
      }
      conflict('review_already_recorded', 'the witness decision for this leg is immutable');
    }
    if (now < leg.endsAt) {
      conflict('review_before_arrival', 'the leg observation window must end before the arrival witness');
    }
    const assessment = evaluateLeg(ledger, shipment, leg);
    if (assessment.evidence.sealDigest !== proposed.sealDigest) {
      conflict('review_wrong_seal', 'the witness must cite the canonical seal of this leg');
    }
    if (!assessment.verifiable) {
      conflict('review_evidence_unverified', 'the witness requires a complete verified manifest', {
        reasons: assessment.reasons,
      });
    }
    const review = ledger.saveReview(shipment.id, leg.id, {
      ...proposed,
      operator: operator.id,
      site: operator.site,
      recordedAt: now,
    });
    ledger.appendAudit(shipment.id, 'review_recorded', operator.id, now, {
      legId,
      decision: proposed.decision,
      sealDigest: proposed.sealDigest,
      requestId: proposed.requestId,
    });
    return { replayed: false, review: reviewView(review) };
  });
}
