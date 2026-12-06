import { recordReview, reviewView } from './chain/attestation.js';
import { assessShipment } from './chain/observations.js';
import { ingestEvidence } from './chain/intake.js';
import { Ledger } from './local/store.js';
import { auditPage, canonicalEvidence, readEvidence } from './release/proof.js';
import { issuePermit, permitProof, permitView, redeemPermit, respondToQuarantine } from './release/permits.js';
import { Problem } from './wire/fields.js';
import { authenticateOperator, readRegistry, requireCapability } from './wire/registry.js';

function registeredShipment(registry, id) {
  const shipment = registry.shipments.get(id);
  if (!shipment) {
    throw new Problem(404, 'shipment_not_found', 'the shipment was not found');
  }
  return shipment;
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
  };
}
