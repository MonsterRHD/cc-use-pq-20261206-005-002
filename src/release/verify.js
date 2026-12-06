import { evaluateEvidence } from '../chain/observations.js';
import { SEAL_SLOT } from '../chain/intake.js';
import { authorizeEnvelope, MAX_SAMPLES, parseEnvelope } from '../wire/envelope.js';
import { hexDigest, identifier, list, malformed, record, sha256, timestamp } from '../wire/fields.js';
import { readRegistry } from '../wire/registry.js';
import { captureProof } from './proof.js';

function receiptIssuer(registry, shipment, permit) {
  const issuer = identifier(permit.issuedBy, 'permit.issuedBy');
  const operator = [...registry.operators.values()].find((candidate) => candidate.id === issuer);
  if (!operator || operator.site !== shipment.origin || !operator.capabilities.includes('issue')) {
    malformed('permit does not identify an issuer authorized for the route');
  }
  if (permit.destination !== shipment.destination) {
    malformed('permit destination differs from the registered route');
  }
  const issuedAt = timestamp(permit.issuedAt, 'permit.issuedAt');
  const expiresAt = timestamp(permit.expiresAt, 'permit.expiresAt');
  const ttl = expiresAt - issuedAt;
  if (ttl < 1_000 || ttl > registry.maxPermitTtlMs) {
    malformed('permit interval exceeds its registered bounds');
  }
  return issuedAt;
}

function recordedWitness(registry, leg, view, issuedAt) {
  record(view, ['requestId', 'operator', 'site', 'sealDigest', 'decision', 'note', 'recordedAt'], 'proof review');
  const operatorId = identifier(view.operator, 'proof review.operator');
  const operator = [...registry.operators.values()].find((candidate) => candidate.id === operatorId);
  if (!operator || operator.site !== leg.to || !operator.capabilities.includes('witness') || view.site !== leg.to) {
    malformed('proof does not identify an authorized arrival witness for ' + leg.id);
  }
  const recordedAt = timestamp(view.recordedAt, 'proof review.recordedAt');
  if (recordedAt < leg.endsAt || recordedAt > issuedAt) {
    malformed('witness time is outside the interval from arrival to issue for ' + leg.id);
  }
  if (view.decision !== 'approve' || typeof view.note !== 'string' || view.note.length > 240 ||
      /[\p{Cc}\p{Cs}]/u.test(view.note)) {
    malformed('permit lacks a valid approval for ' + leg.id);
  }
  return {
    request_id: identifier(view.requestId, 'proof review.requestId'),
    operator: operatorId,
    site: view.site,
    seal_digest: hexDigest(view.sealDigest, 'proof review.sealDigest'),
    decision: view.decision,
    note: view.note,
    recorded_at: recordedAt,
  };
}

function normalizePage(registry, shipment, leg, items, issuedAt) {
  const slots = new Map();
  for (const value of list(items, 2, MAX_SAMPLES + 1, 'leg evidence')) {
    record(value, ['digest', 'slot', 'receivedAt', 'statement', 'signature'], 'evidence record');
    const envelope = parseEnvelope({ statement: value.statement, signature: value.signature });
    const receivedAt = timestamp(value.receivedAt, 'evidence.receivedAt');
    if (receivedAt > issuedAt) {
      malformed('evidence was received after the permit was issued');
    }
    const route = authorizeEnvelope(registry, envelope, receivedAt);
    if (route.shipment !== shipment || route.leg !== leg) {
      malformed('evidence belongs to another leg or shipment');
    }
    const { statement, signature, digest } = envelope;
    const slot = statement.kind === 'seal' ? SEAL_SLOT : statement.payload.seq;
    if (slot !== value.slot || digest !== value.digest || slots.has(slot)) {
      malformed('evidence has a duplicate slot or incorrect index or digest');
    }
    slots.set(slot, { slot, digest, receivedAt, wire: JSON.stringify({ statement, signature }) });
  }
  const seal = slots.get(SEAL_SLOT);
  if (!seal) malformed('evidence bundle omits the signed seal for ' + leg.id);
  slots.delete(SEAL_SLOT);
  return { seal, samples: [...slots.values()].sort((left, right) => left.slot - right.slot) };
}

export function verifyHistoricalEvidence(config, bundle) {
  record(bundle, ['permit', 'proof', 'evidence'], 'audit bundle');
  const { permit, proof, evidence } = bundle;
  record(permit, [
    'id', 'shipmentId', 'destination', 'issuedBy', 'issuedAt', 'expiresAt',
    'status', 'finalizedAt', 'proofDigest',
  ], 'permit');
  const registry = readRegistry(config);
  const shipment = registry.shipments.get(identifier(permit.shipmentId, 'permit.shipmentId'));
  if (!shipment) malformed('permit is outside the registry');
  const issuedAt = receiptIssuer(registry, shipment, permit);
  record(proof, ['digest', 'body'], 'proof');
  record(proof.body, ['version', 'shipmentId', 'origin', 'destination', 'policy', 'legs'], 'proof body');
  const digest = hexDigest(proof.digest, 'proof.digest');
  if (digest !== permit.proofDigest || digest !== sha256(JSON.stringify(proof.body))) {
    malformed('permit and proof hashes disagree');
  }
  const claims = list(proof.body.legs, shipment.legs.length, shipment.legs.length, 'proof legs');
  record(evidence, shipment.legs.map(({ id }) => id), 'evidence by leg');
  const evaluations = shipment.legs.map((leg, index) => {
    const claim = claims[index];
    record(claim, ['legId', 'sealDigest', 'manifest', 'sampleCount', 'conditions', 'review'], 'leg proof');
    if (claim.legId !== leg.id) malformed('proof legs differ from registered route order');
    const review = recordedWitness(registry, leg, claim.review, issuedAt);
    const { seal, samples } = normalizePage(registry, shipment, leg, evidence[leg.id], issuedAt);
    if (seal.digest !== review.seal_digest ||
        [seal, ...samples].some((item) => item.receivedAt > review.recorded_at)) {
      malformed('recorded arrival witness predates evidence or cites another seal');
    }
    const evaluation = evaluateEvidence(shipment.policy, leg, { seal, samples, review });
    if (!evaluation.eligible) {
      malformed('evidence does not qualify for ' + leg.id + ': ' + evaluation.reasons.join(', '));
    }
    return evaluation;
  });
  const recomputed = captureProof(shipment, { evaluations });
  if (recomputed.digest !== digest) {
    malformed('recomputed route, policy and evidence do not match the issued proof');
  }
  return { shipmentId: shipment.id, proofDigest: digest, verifiedLegs: evaluations.length };
}
