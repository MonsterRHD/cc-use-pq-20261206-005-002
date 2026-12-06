import { authorizeEnvelope, parseEnvelope } from '../wire/envelope.js';

export const SEAL_SLOT = -1;

export function sealCount(row) {
  return row ? JSON.parse(row.wire).statement.payload.sampleCount : null;
}

function contradiction(ledger, envelope, slot, now, code, other) {
  const { shipmentId, legId, deviceId } = envelope.statement;
  ledger.saveEvidence(envelope, slot, 'contradiction', now);
  ledger.holdLeg(shipmentId, legId, envelope.digest, code, now);
  ledger.appendAudit(shipmentId, 'leg_quarantined', deviceId, now, {
    legId,
    slot,
    digest: envelope.digest,
    otherDigest: other.digest,
    code,
  });
  return {
    disposition: 'quarantined',
    digest: envelope.digest,
    receivedAt: now,
    changed: true,
    code,
  };
}

function intake(ledger, envelope, now) {
  const { statement, digest } = envelope;
  const { shipmentId, legId, deviceId, kind, payload } = statement;
  const known = ledger.evidenceByDigest(shipmentId, legId, digest);
  if (known) {
    return {
      digest,
      disposition: 'duplicate',
      originalDisposition: known.category === 'canonical' ? 'accepted' : 'quarantined',
      receivedAt: known.received_at,
    };
  }
  const quarantine = ledger.quarantine(shipmentId, legId);
  if (quarantine) {
    return {
      digest,
      disposition: 'closed',
      code: quarantine.code,
    };
  }
  const slot = kind === 'sample' ? payload.seq : SEAL_SLOT;
  const existing = ledger.canonicalAt(shipmentId, legId, slot);
  if (existing) {
    return contradiction(ledger, envelope, slot, now, 'conflicting_slot', existing);
  }
  if (kind === 'seal') {
    const { largest_slot: largest } = ledger.canonicalSummary(shipmentId, legId);
    if (largest !== null && largest >= payload.sampleCount) {
      const other = ledger.canonicalAt(shipmentId, legId, largest);
      return contradiction(ledger, envelope, slot, now, 'seal_excludes_sample', other);
    }
  } else {
    const seal = ledger.canonicalAt(shipmentId, legId, SEAL_SLOT);
    if (seal && payload.seq >= sealCount(seal)) {
      return contradiction(ledger, envelope, slot, now, 'sample_outside_seal', seal);
    }
  }
  ledger.saveEvidence(envelope, slot, 'canonical', now);
  ledger.appendAudit(shipmentId, kind === 'seal' ? 'seal_received' : 'sample_received', deviceId, now, {
    legId,
    slot,
    digest,
  });
  return { disposition: 'accepted', digest, receivedAt: now };
}

export function ingestEvidence(registry, ledger, wire, now, onQuarantine) {
  const envelope = parseEnvelope(wire);
  const { shipment, leg } = authorizeEnvelope(registry, envelope, now);
  return ledger.write(() => {
    const { changed, ...receipt } = intake(ledger, envelope, now);
    if (changed) {
      onQuarantine(shipment.id, leg.id, receipt.code);
    }
    return receipt;
  });
}
