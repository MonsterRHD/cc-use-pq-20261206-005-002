import { parseEnvelope } from '../wire/envelope.js';
import { SEAL_SLOT, sealCount } from '../chain/intake.js';
import { evaluateLeg } from '../chain/observations.js';
import { reviewView } from '../chain/attestation.js';

function sourceSummary(ledger, shipment, leg, digest) {
  return ledger.stationSourcesForDigest(shipment, leg, digest)
    .map((row) => ({ site: row.site, receivedAt: row.received_at, receiptId: row.receipt_id }));
}

function raiseMergeConflict(ledger, shipment, leg, envelope, slot, code, other, now, extra = {}) {
  const { digest } = envelope;
  ledger.saveEvidence(envelope, slot, 'contradiction', now);
  ledger.holdLeg(shipment.id, leg.id, digest, code, now);
  const incomingSources = sourceSummary(ledger, shipment.id, leg.id, digest);
  const existingSources = other ? sourceSummary(ledger, shipment.id, leg.id, other.digest) : [];
  ledger.appendAudit(shipment.id, 'leg_quarantined', envelope.statement.deviceId, now, {
    legId: leg.id,
    slot,
    digest,
    otherDigest: other?.digest ?? null,
    code,
    merge: true,
    incomingSources,
    existingSources,
    ...extra,
  });
  return {
    code,
    digest,
    slot,
    otherDigest: other?.digest ?? null,
    incomingSources,
    existingSources,
    recordedAt: now,
  };
}

function evaluationView(evaluation) {
  return {
    legId: evaluation.legId,
    evidence: evaluation.evidence,
    quarantine: evaluation.quarantine,
    conditions: evaluation.conditions,
    review: reviewView(evaluation.review),
    verifiable: evaluation.verifiable,
    eligible: evaluation.eligible,
    reasons: evaluation.reasons,
  };
}

/**
 * Consolidate every durable station reception for a leg into the center's
 * canonical evidence. Identical signed content (same digest) is adopted once
 * while every station source is retained in station_messages. Different signed
 * content occupying the same slot from the two reception paths is a
 * cross-station contradiction and quarantines the whole leg — complete
 * sequence numbers do not make such a leg handover-ready.
 *
 * Must run inside `ledger.write`.
 */
export function mergeLegSources(ledger, registry, shipment, leg, now) {
  const rows = ledger.stationMessagesForLeg(shipment.id, leg.id);
  const adopted = [];
  let duplicates = 0;
  let closed = 0;
  let conflict = null;
  let processed = 0;

  for (const row of rows) {
    processed += 1;
    const envelope = parseEnvelope(JSON.parse(row.wire));
    const { statement, digest } = envelope;
    const slot = statement.kind === 'sample' ? statement.payload.seq : SEAL_SLOT;

    if (ledger.evidenceByDigest(shipment.id, leg.id, digest)) {
      duplicates += 1;
      continue;
    }
    const quarantine = ledger.quarantine(shipment.id, leg.id);
    if (quarantine) {
      closed += 1;
      continue;
    }

    const existing = ledger.canonicalAt(shipment.id, leg.id, slot);
    if (existing) {
      conflict = raiseMergeConflict(ledger, shipment, leg, envelope, slot,
        'cross_station_slot_conflict', existing, now, {
          reason: 'two stations confirmed different signed content in the same slot',
        });
      break;
    }

    if (statement.kind === 'seal') {
      const { largest_slot: largest } = ledger.canonicalSummary(shipment.id, leg.id);
      if (largest !== null && largest >= statement.payload.sampleCount) {
        const other = ledger.canonicalAt(shipment.id, leg.id, largest);
        conflict = raiseMergeConflict(ledger, shipment, leg, envelope, SEAL_SLOT,
          'seal_excludes_sample', other, now);
        break;
      }
    } else {
      const seal = ledger.canonicalAt(shipment.id, leg.id, SEAL_SLOT);
      if (seal && statement.payload.seq >= sealCount(seal)) {
        conflict = raiseMergeConflict(ledger, shipment, leg, envelope, slot,
          'sample_outside_seal', seal, now);
        break;
      }
    }

    // Preserve the original station reception time so witness/evidence ordering
    // and the offline proof verification keep their historical meaning.
    ledger.saveEvidence(envelope, slot, 'canonical', row.received_at);
    ledger.appendAudit(shipment.id, 'station_message_merged', statement.deviceId, now, {
      legId: leg.id,
      slot,
      digest,
      site: row.site,
      receivedAt: row.received_at,
    });
    adopted.push({ digest, slot, site: row.site, receivedAt: row.received_at });
  }

  ledger.appendAudit(shipment.id, 'leg_sources_merged', 'gateway', now, {
    legId: leg.id,
    totalStationMessages: rows.length,
    adopted: adopted.length,
    duplicates,
    closed,
    conflictCode: conflict?.code ?? null,
  });

  const evaluation = evaluateLeg(ledger, shipment, leg);
  return {
    legId: leg.id,
    totalStationMessages: rows.length,
    processed,
    adopted,
    duplicates,
    closed,
    conflict,
    changed: Boolean(conflict),
    code: conflict?.code ?? null,
    evaluation: evaluationView(evaluation),
  };
}

/**
 * Re-evaluate a recorded station-local witness against the current merged view
 * without mutating anything. Used by the status/sufficiency API and by the
 * adoption action.
 */
export function evaluateLocalWitness(ledger, registry, shipment, leg, witnessRow) {
  const evaluation = evaluateLeg(ledger, shipment, leg);
  const reasons = [];
  const witness = {
    id: witnessRow.id,
    requestId: witnessRow.request_id,
    operator: witnessRow.operator,
    site: witnessRow.site,
    sealDigest: witnessRow.seal_digest,
    decision: witnessRow.decision,
    note: witnessRow.note,
    recordedAt: witnessRow.recorded_at,
    snapshot: JSON.parse(witnessRow.snapshot),
    viewHash: witnessRow.view_hash,
    adoptedAt: witnessRow.adopted_at,
  };

  const operator = [...registry.operators.values()]
    .find((candidate) => candidate.id === witness.operator);
  if (!operator || operator.site !== leg.to || !operator.capabilities.includes('witness') ||
      witness.site !== leg.to) {
    reasons.push('witness_identity_not_authorized');
  }
  if (witness.decision !== 'approve') reasons.push('local_witness_hold');
  if (witness.recordedAt < leg.endsAt) reasons.push('witness_before_arrival');

  const visible = ledger.stationMessagesForSite(shipment.id, leg.id, witness.site);
  const cited = visible.find((row) => row.digest === witness.sealDigest && row.slot === SEAL_SLOT);
  if (!cited) {
    reasons.push('witness_seal_not_visible_at_station');
  } else if (cited.received_at > witness.recordedAt) {
    reasons.push('witness_recorded_before_local_seal');
  }

  if (evaluation.quarantine) {
    reasons.push(evaluation.quarantine.code);
  }
  if (!evaluation.evidence.sealDigest) {
    reasons.push('awaiting_merged_seal');
  } else if (evaluation.evidence.sealDigest !== witness.sealDigest) {
    reasons.push('witness_seal_differs_from_merged');
  }
  if (evaluation.evidence.manifestMatches !== true) {
    reasons.push('merged_manifest_not_verified');
    for (const reason of evaluation.reasons) {
      if (!reasons.includes(reason) && reason !== 'awaiting_review' && reason !== 'review_hold') {
        reasons.push(reason);
      }
    }
  }

  const sufficient = reasons.length === 0;
  const explanation = sufficient
    ? 'the offline station witness cites the merged canonical seal, the merged manifest verifies and no dispute blocks the leg; it can be adopted as the formal arrival witness'
    : 'the original station witness does not support release on the current merged view: ' +
      reasons.join(', ');
  return {
    witness,
    verdict: sufficient ? 'sufficient' : 'insufficient',
    sufficient,
    reasons,
    explanation,
    mergedSealDigest: evaluation.evidence.sealDigest,
    releaseReasons: evaluation.reasons,
    leg: evaluationView(evaluation),
  };
}
