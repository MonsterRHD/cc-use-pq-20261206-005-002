import { recordReview, reviewView } from './chain/attestation.js';
import { assessShipment } from './chain/observations.js';
import { ingestEvidence } from './chain/intake.js';
import { Ledger } from './local/store.js';
import { auditPage, canonicalEvidence, readEvidence } from './release/proof.js';
import { issuePermit, permitProof, permitView, redeemPermit, respondToQuarantine } from './release/permits.js';
import { Problem } from './wire/fields.js';
import { authenticateOperator, readRegistry, requireCapability } from './wire/registry.js';
import { recordGrant, recordTransfer, authorityTimeline, requireAuthorityManager } from './cross/authority.js';
import {
  buildLegReception,
  buildShipmentReception,
  receiptPage,
  stationAck,
  stationReceive,
} from './cross/reception.js';
import { mergeLegSources } from './cross/merge.js';
import {
  adoptLocalWitness,
  getLocalWitness,
  listLocalWitnesses,
  recordLocalWitness,
} from './cross/local-witness.js';

function registeredShipment(registry, id) {
  const shipment = registry.shipments.get(id);
  if (!shipment) {
    throw new Problem(404, 'shipment_not_found', 'the shipment was not found');
  }
  return shipment;
}

function registeredLeg(shipment, legId) {
  const leg = shipment.legsById.get(legId);
  if (!leg) {
    throw new Problem(404, 'leg_not_found', 'shipment leg was not found');
  }
  return leg;
}

export function createGateway({ config, database, clock = Date.now }) {
  const registry = readRegistry(config);
  const ledger = new Ledger(database, registry.fingerprint);

  function authorized(header, shipmentId, capability) {
    const operator = authenticateOperator(registry, header);
    const shipment = registeredShipment(registry, shipmentId);
    requireCapability(operator, capability, shipment.sites);
    return { operator, shipment };
  }

  function stationOperator(header, site) {
    const operator = authenticateOperator(registry, header);
    if (operator.site !== site || !operator.capabilities.includes('confirm')) {
      throw new Problem(403, 'operator_scope_denied',
        'the operator may only record receptions for its own confirming station');
    }
    return operator;
  }

  function authorityManager(header, shipmentId) {
    const operator = authenticateOperator(registry, header);
    const shipment = registeredShipment(registry, shipmentId);
    requireAuthorityManager(operator, shipment);
    return { operator, shipment };
  }

  return {
    close() {
      ledger.close();
    },

    ingest(wire) {
      const now = clock();
      return ingestEvidence(registry, ledger, wire, now, (shipmentId, legId, code) => {
        respondToQuarantine(ledger, shipmentId, legId, code, now);
      });
    },

    review(header, shipmentId, legId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'witness');
      return recordReview(ledger, shipment, legId, operator, body, clock());
    },

    issue(header, shipmentId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'issue');
      return issuePermit(ledger, shipment, operator, body, registry.maxPermitTtlMs, clock());
    },

    redeem(header, shipmentId, permitId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'redeem');
      return redeemPermit(ledger, shipment, operator, permitId, body, clock());
    },

    status(header, shipmentId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const now = clock();
      return ledger.read(() => {
        const assessment = assessShipment(ledger, shipment);
        const released = ledger.redeemedPermit(shipment.id);
        const latest = ledger.latestPermits(shipment.id, 1)[0];
        return {
          shipmentId,
          origin: shipment.origin,
          destination: shipment.destination,
          evidenceEligible: assessment.eligible,
          operationalState: released ? 'released' : assessment.eligible ? 'eligible' : 'held',
          releaseDisputed: Boolean(released) && !assessment.eligible,
          releasedPermitId: released?.id ?? null,
          latestPermit: latest ? permitView(latest, now) : null,
          legs: assessment.evaluations.map((evaluation) => ({
            ...evaluation,
            review: reviewView(evaluation.review),
          })),
          reception: buildShipmentReception(ledger, registry, shipment, now),
        };
      });
    },

    proof(header, shipmentId, permitId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const now = clock();
      return ledger.read(() => permitProof(ledger, shipment, permitId, now));
    },

    evidence(header, shipmentId, legId, digest) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      return readEvidence(ledger, shipment, legId, digest);
    },

    canonical(header, shipmentId, legId, cursor, limit) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      return canonicalEvidence(ledger, shipment, legId, cursor, limit);
    },

    audit(header, shipmentId, cursor, limit) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      return auditPage(ledger, shipment, cursor, limit);
    },

    // ---- Cross-station confirmation and merging -----------------------------

    grantAuthority(header, shipmentId, legId, body) {
      const { shipment, operator } = authorityManager(header, shipmentId);
      const leg = registeredLeg(shipment, legId);
      const now = clock();
      return ledger.write(() => recordGrant(ledger, registry, shipment, leg, operator, body, now));
    },

    transferAuthority(header, shipmentId, legId, body) {
      const { shipment, operator } = authorityManager(header, shipmentId);
      const leg = registeredLeg(shipment, legId);
      const now = clock();
      return ledger.write(() => recordTransfer(ledger, registry, shipment, leg, operator, body, now));
    },

    authority(header, shipmentId, legId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const leg = registeredLeg(shipment, legId);
      return ledger.read(() => authorityTimeline(ledger, shipment, leg));
    },

    stationIngest(header, site, wire) {
      const operator = stationOperator(header, site);
      const now = clock();
      return ledger.write(() => stationReceive(ledger, registry, site, wire, now, operator.id));
    },

    stationAck(site, body) {
      if (!registry.sites.has(site)) {
        throw new Problem(404, 'station_not_found', 'the station is not registered: ' + site);
      }
      const now = clock();
      return ledger.read(() => stationAck(ledger, site, body, now));
    },

    stationReceipts(header, site, cursor, limit, legId = null) {
      const operator = authenticateOperator(registry, header);
      if (operator.site !== site ||
          (!operator.capabilities.includes('confirm') && !operator.capabilities.includes('inspect'))) {
        throw new Problem(403, 'operator_scope_denied',
          'the operator may only read receipts for its own station');
      }
      if (!registry.sites.has(site)) {
        throw new Problem(404, 'station_not_found', 'the station is not registered: ' + site);
      }
      return ledger.read(() => receiptPage(ledger, site, cursor, limit, legId));
    },

    mergeLeg(header, shipmentId, legId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const leg = registeredLeg(shipment, legId);
      const now = clock();
      return ledger.write(() => {
        const result = mergeLegSources(ledger, registry, shipment, leg, now);
        if (result.changed) {
          respondToQuarantine(ledger, shipment.id, leg.id, result.code, now);
        }
        return result;
      });
    },

    legReception(header, shipmentId, legId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const leg = registeredLeg(shipment, legId);
      const now = clock();
      return ledger.read(() => buildLegReception(ledger, registry, shipment, leg, now));
    },

    shipmentReception(header, shipmentId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const now = clock();
      return ledger.read(() => buildShipmentReception(ledger, registry, shipment, now));
    },

    localReview(header, shipmentId, legId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'witness');
      const leg = registeredLeg(shipment, legId);
      return recordLocalWitness(ledger, registry, shipment, leg, operator, body, clock());
    },

    localReviews(header, shipmentId, legId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const leg = registeredLeg(shipment, legId);
      return ledger.read(() => listLocalWitnesses(ledger, registry, shipment, leg));
    },

    localReviewStatus(header, shipmentId, legId, witnessId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const leg = registeredLeg(shipment, legId);
      return ledger.read(() => getLocalWitness(ledger, registry, shipment, leg, witnessId));
    },

    adoptLocalReview(header, shipmentId, legId, witnessId) {
      const { shipment, operator } = authorized(header, shipmentId, 'witness');
      const leg = registeredLeg(shipment, legId);
      return adoptLocalWitness(ledger, registry, shipment, leg, operator, witnessId, clock());
    },
  };
}
