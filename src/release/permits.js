import { randomUUID } from 'node:crypto';
import { assessShipment } from '../chain/observations.js';
import { conflict, identifier, integer, Problem, record } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { captureProof } from './proof.js';

function effectiveStatus(row, now) {
  return row.status === 'active' && now >= row.expires_at ? 'expired' : row.status;
}

export function permitView(row, now) {
  return {
    id: row.id,
    shipmentId: row.shipment,
    destination: row.destination,
    issuedBy: row.issued_by,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    status: effectiveStatus(row, now),
    finalizedAt: row.finalized_at ?? (now >= row.expires_at ? row.expires_at : null),
    proofDigest: JSON.parse(row.proof).digest,
  };
}

function redemptionView(row) {
  return row && {
    requestId: row.request_id,
    operator: row.operator,
    site: row.site,
    redeemedAt: row.redeemed_at,
  };
}

function expireIfDue(ledger, row, now) {
  if (!row || row.status !== 'active' || effectiveStatus(row, now) !== 'expired') {
    return false;
  }
  ledger.finalizePermit(row.id, 'expired', row.expires_at);
  ledger.appendAudit(row.shipment, 'permit_expired', 'gateway', now, { permitId: row.id, expiresAt: row.expires_at });
  return true;
}

export function issuePermit(ledger, shipment, operator, payload, maxTtlMs, now) {
  requireCapability(operator, 'issue', new Set([shipment.origin]));
  record(payload, ['requestId', 'ttlMs'], 'permit issue request');
  const requestId = identifier(payload.requestId, 'permit.requestId');
  const ttlMs = integer(payload.ttlMs, 1_000, maxTtlMs, 'permit.ttlMs');
  return ledger.write(() => {
    const existing = ledger.permitByRequest(shipment.id, requestId);
    if (existing) {
      if (existing.issued_by !== operator.id || existing.ttl_ms !== ttlMs) {
        conflict('issue_request_conflict', 'the request ID is already bound to different issuance details');
      }
      return { replayed: true, permit: permitView(existing, now) };
    }
    if (ledger.redeemedPermit(shipment.id)) {
      conflict('shipment_released', 'the shipment already has a completed redemption');
    }
    const current = ledger.activePermit(shipment.id);
    if (current && !expireIfDue(ledger, current, now)) {
      conflict('active_permit_exists', 'the shipment already has an active permit');
    }
    const assessment = assessShipment(ledger, shipment);
    if (!assessment.eligible) {
      conflict('shipment_on_hold', 'the shipment cannot be released on the current evidence', {
        blockers: assessment.blockers,
      });
    }
    const proof = captureProof(shipment, assessment);
    const permit = ledger.savePermit(shipment.id, {
      id: randomUUID(),
      requestId,
      issuedBy: operator.id,
      destination: shipment.destination,
      ttlMs,
      issuedAt: now,
      expiresAt: now + ttlMs,
      proof,
    });
    ledger.appendAudit(shipment.id, 'permit_issued', operator.id, now, {
      permitId: permit.id,
      requestId,
      destination: shipment.destination,
      proofDigest: proof.digest,
    });
    return { replayed: false, permit: permitView(permit, now) };
  });
}

export function respondToQuarantine(ledger, shipmentId, legId, code, now) {
  const current = ledger.activePermit(shipmentId);
  if (current && !expireIfDue(ledger, current, now)) {
    ledger.finalizePermit(current.id, 'revoked', now);
    ledger.appendAudit(shipmentId, 'permit_revoked', 'gateway', now, {
      permitId: current.id,
      legId,
      code,
    });
  }
  const completed = ledger.redeemedPermit(shipmentId);
  if (completed) {
    ledger.appendAudit(shipmentId, 'evidence_disputed_after_redemption', 'gateway', now, {
      permitId: completed.id,
      legId,
      code,
    });
  }
}

export function redeemPermit(ledger, shipment, operator, permitId, payload, now) {
  requireCapability(operator, 'redeem', new Set([shipment.destination]));
  record(payload, ['requestId'], 'redemption request');
  const requestId = identifier(payload.requestId, 'redemption.requestId');
  const result = ledger.write(() => {
    const row = ledger.permit(shipment.id, permitId);
    if (!row) {
      throw new Problem(404, 'permit_not_found', 'the shipment permit was not found');
    }
    const existing = ledger.redemption(row.id);
    if (existing) {
      if (existing.request_id !== requestId || existing.operator !== operator.id) {
        conflict('permit_already_redeemed', 'a different request redeemed the permit');
      }
      return { replayed: true, permit: permitView(row, now), redemption: redemptionView(existing) };
    }
    expireIfDue(ledger, row, now);
    const status = effectiveStatus(row, now);
    if (status !== 'active') {
      return { rejectedStatus: status };
    }
    if (now < row.issued_at) {
      throw new Problem(503, 'clock_before_issue', 'the ledger clock precedes the issue time');
    }
    const assessment = assessShipment(ledger, shipment);
    if (!assessment.eligible || captureProof(shipment, assessment).digest !== JSON.parse(row.proof).digest) {
      conflict('permit_evidence_changed', 'the shipment no longer qualifies on the issued evidence');
    }
    const redemption = ledger.saveRedemption(row.id, requestId, operator, now);
    ledger.finalizePermit(row.id, 'redeemed', now);
    ledger.appendAudit(shipment.id, 'permit_redeemed', operator.id, now, {
      permitId: row.id,
      requestId,
      site: operator.site,
    });
    return {
      replayed: false,
      permit: permitView(ledger.permit(shipment.id, row.id), now),
      redemption: redemptionView(redemption),
    };
  });
  if (result.rejectedStatus) {
    conflict('permit_unavailable', 'the permit can no longer be redeemed', { status: result.rejectedStatus });
  }
  return result;
}

export function permitProof(ledger, shipment, id, now) {
  const row = ledger.permit(shipment.id, id);
  if (!row) {
    throw new Problem(404, 'permit_not_found', 'the shipment permit was not found');
  }
  return {
    permit: permitView(row, now),
    proof: JSON.parse(row.proof),
    redemption: redemptionView(ledger.redemption(id)) ?? null,
  };
}
