import { randomUUID } from 'node:crypto';
import { MAX_SAMPLES, authorizeEnvelope, parseEnvelope } from '../wire/envelope.js';
import { hexDigest, identifier, Problem, sha256 } from '../wire/fields.js';
import { SEAL_SLOT } from '../chain/intake.js';
import { evaluateLeg, missingRanges } from '../chain/observations.js';
import { authorityForSite, authorityTimeline, currentHolderForSlot } from './authority.js';

export function receiptDigestOf(receipt) {
  return sha256(JSON.stringify({
    receiptId: receipt.receiptId,
    shipmentId: receipt.shipment,
    legId: receipt.leg,
    site: receipt.site,
    digest: receipt.digest,
    slot: receipt.slot,
    issuedAt: receipt.issuedAt,
    scopeFrom: receipt.scopeFrom,
    scopeThrough: receipt.scopeThrough,
    includeSeal: receipt.includeSeal ? 1 : 0,
  }));
}

export function receiptView(row) {
  if (!row) return null;
  return {
    receiptId: row.receipt_id,
    shipmentId: row.shipment,
    legId: row.leg,
    digest: row.digest,
    site: row.site,
    slot: row.slot,
    grantId: row.grant_id,
    scope: {
      seqFrom: row.scope_from,
      seqThrough: row.scope_through,
      includeSeal: row.seal_included === 1,
    },
    issuedAt: row.issued_at,
    receiptDigest: row.receipt_digest,
  };
}

function stationMessageView(row) {
  return {
    shipmentId: row.shipment,
    legId: row.leg,
    site: row.site,
    digest: row.digest,
    slot: row.slot,
    receivedAt: row.received_at,
    receiptId: row.receipt_id,
    statement: JSON.parse(row.wire).statement,
    signature: JSON.parse(row.wire).signature,
  };
}

/**
 * Record one signed message as durably received by a station.
 *
 * The envelope is fully verified (device signature, shipment/leg binding and
 * observation window) BEFORE any row is written. A cache-release receipt is
 * created in the same transaction only when the station currently holds
 * confirmation authority over the message slot. Material stored after a
 * handover by the old station is still kept and later merged, but produces no
 * receipt that could release the device cache.
 */
export function stationReceive(ledger, registry, site, wire, now, actor = 'station:' + site) {
  if (!registry.sites.has(site)) {
    throw new Problem(404, 'station_not_found', 'the station is not registered: ' + site);
  }
  const envelope = parseEnvelope(wire);
  const { shipment, leg } = authorizeEnvelope(registry, envelope, now);
  const { statement, digest } = envelope;
  const slot = statement.kind === 'sample' ? statement.payload.seq : SEAL_SLOT;

  const existing = ledger.stationMessage(shipment.id, leg.id, site, digest);
  if (existing) {
    const receipt = existing.receipt_id ? receiptView(ledger.receiptById(existing.receipt_id)) : null;
    return {
      disposition: 'duplicate',
      digest,
      slot,
      site,
      receivedAt: existing.received_at,
      receipt,
      authority: { authorized: Boolean(receipt), holder: site },
      reason: receipt ? null : 'stored_without_release_receipt',
    };
  }

  ledger.saveStationMessage({
    shipment: shipment.id,
    leg: leg.id,
    site,
    digest,
    slot,
    receivedAt: now,
    envelope,
    receiptId: null,
  });

  const decision = authorityForSite(ledger, shipment, leg, site, slot, now);
  if (decision.authorized) {
    const receipt = {
      receiptId: 'rcpt-' + randomUUID(),
      shipment: shipment.id,
      leg: leg.id,
      digest,
      site,
      slot,
      grantId: decision.grantId,
      scopeFrom: decision.scope.seqFrom,
      scopeThrough: decision.scope.seqThrough,
      includeSeal: decision.scope.includeSeal,
      issuedAt: now,
    };
    receipt.receiptDigest = receiptDigestOf(receipt);
    const row = ledger.saveReceipt(receipt);
    ledger.attachStationReceipt(shipment.id, leg.id, site, digest, receipt.receiptId);
    ledger.appendAudit(shipment.id, 'station_receipt_issued', actor, now, {
      legId: leg.id, site, digest, slot, receiptId: receipt.receiptId, grantId: decision.grantId,
    });
    return {
      disposition: 'stored',
      digest,
      slot,
      site,
      receivedAt: now,
      receipt: receiptView(row),
      authority: { authorized: true, holder: site, grantId: decision.grantId },
      reason: null,
    };
  }

  ledger.appendAudit(shipment.id, 'station_material_stored_without_receipt', actor, now, {
    legId: leg.id, site, digest, slot,
    authorityHolder: decision.holder,
    code: 'outside_confirmation_scope',
  });
  return {
    disposition: 'stored',
    digest,
    slot,
    site,
    receivedAt: now,
    receipt: null,
    authority: { authorized: false, holder: decision.holder },
    reason: 'outside_confirmation_scope',
  };
}

/** Device-side reconciliation: return only durable, issued receipts. */
export function stationAck(ledger, site, payload, now) {
  const body = payload ?? {};
  let requestId = null;
  if (body.requestId !== undefined && body.requestId !== null) {
    requestId = identifier(body.requestId, 'ack.requestId');
  }
  if (!Array.isArray(body.digests) || body.digests.length < 1 || body.digests.length > 256) {
    throw new Problem(400, 'invalid_input', 'ack.digests must contain between 1 and 256 digests');
  }
  const digests = body.digests.map((value) => hexDigest(value, 'ack.digest'));
  if (new Set(digests).size !== digests.length) {
    throw new Problem(400, 'invalid_input', 'ack.digests must be unique');
  }
  const rows = ledger.receiptsForSiteDigests(site, digests);
  const found = new Map(rows.map((row) => [row.digest, row]));
  const receipts = digests.filter((digest) => found.has(digest)).map((digest) => receiptView(found.get(digest)));
  const unconfirmed = digests.filter((digest) => !found.has(digest))
    .map((digest) => ({ digest, reason: 'no_durable_receipt_at_site' }));
  return { requestId, site, confirmedAt: now, receipts, unconfirmed };
}

export function receiptPage(ledger, site, cursor, limit, legId = null) {
  const rows = ledger.receiptsForSitePage(site, cursor, limit + 1, legId);
  const page = rows.slice(0, limit);
  return {
    site,
    receipts: page.map((row) => receiptView(row)),
    nextCursor: rows.length > limit ? page.at(-1).cursor : null,
  };
}

function buildBackfill(ledger, shipment, leg, missing, now) {
  if (!missing.length) return [];
  const stationRows = ledger.stationMessagesForLeg(shipment.id, leg.id);
  const receiptRows = ledger.receiptsForLeg(shipment.id, leg.id);
  const groups = [];
  for (const range of missing) {
    const entries = [];
    for (let slot = range.from; slot <= range.through; slot++) {
      const holders = stationRows.filter((row) => row.slot === slot);
      const slotReceipts = receiptRows.filter((row) => row.slot === slot);
      const receiptSites = new Set(slotReceipts.map((row) => row.site));
      const holdingSites = [...new Set(holders.map((row) => row.site))];
      const current = currentHolderForSlot(ledger, shipment, leg, slot, now);
      let responsibleSite = null;
      if (current && (receiptSites.has(current) || holdingSites.includes(current))) {
        responsibleSite = current;
      } else if (slotReceipts.length) {
        responsibleSite = slotReceipts.sort((a, b) => b.issued_at - a.issued_at)[0].site;
      } else if (holders.length) {
        responsibleSite = holders.sort((a, b) => b.received_at - a.received_at)[0].site;
      }
      entries.push({
        slot,
        responsibleSite,
        deviceCacheCleared: slotReceipts.length > 0,
        receipts: slotReceipts.map(receiptView),
        holdingSites,
        action: slotReceipts.length
          ? 'station_relay_receipted_copy'
          : holders.length ? 'station_relay_stored_copy' : 'device_recapture',
      });
    }
    groups.push({ range: { from: range.from, through: range.through }, entries });
  }
  return groups;
}

export function buildLegReception(ledger, registry, shipment, leg, now) {
  const evaluation = evaluateLeg(ledger, shipment, leg);
  const stationRows = ledger.stationMessagesForLeg(shipment.id, leg.id);
  const receiptRows = ledger.receiptsForLeg(shipment.id, leg.id);
  const timeline = authorityTimeline(ledger, shipment, leg);

  const sites = new Map();
  for (const row of stationRows) {
    const aggregate = sites.get(row.site) ?? {
      site: row.site,
      receivedCount: 0,
      slots: [],
      digests: [],
      firstReceivedAt: row.received_at,
      lastReceivedAt: row.received_at,
      receiptCount: 0,
      receipts: [],
    };
    aggregate.receivedCount += 1;
    if (!aggregate.slots.includes(row.slot)) aggregate.slots.push(row.slot);
    aggregate.digests.push(row.digest);
    aggregate.firstReceivedAt = Math.min(aggregate.firstReceivedAt, row.received_at);
    aggregate.lastReceivedAt = Math.max(aggregate.lastReceivedAt, row.received_at);
    sites.set(row.site, aggregate);
  }
  for (const row of receiptRows) {
    const aggregate = sites.get(row.site) ?? {
      site: row.site, receivedCount: 0, slots: [], digests: [],
      firstReceivedAt: row.issued_at, lastReceivedAt: row.issued_at, receiptCount: 0, receipts: [],
    };
    aggregate.receiptCount += 1;
    aggregate.receipts.push(receiptView(row));
    if (!aggregate.slots.includes(row.slot)) aggregate.slots.push(row.slot);
    sites.set(row.site, aggregate);
  }
  for (const aggregate of sites.values()) {
    aggregate.slots.sort((a, b) => a - b);
    aggregate.receipts.sort((a, b) => a.issuedAt - b.issuedAt);
  }

  const canonicalSamples = ledger.canonicalThrough(shipment.id, leg.id, 0, MAX_SAMPLES - 1);
  const canonicalDigests = new Set(canonicalSamples.map((row) => row.digest));
  const sealRow = ledger.canonicalAt(shipment.id, leg.id, SEAL_SLOT);
  if (sealRow) canonicalDigests.add(sealRow.digest);
  const unmergedReceipts = receiptRows
    .filter((row) => !canonicalDigests.has(row.digest))
    .map(receiptView);

  // Seals already durable at stations let the center plan coverage even before
  // the merge has populated the canonical seal slot.
  const stationSealMap = new Map();
  for (const row of stationRows.filter((candidate) => candidate.slot === SEAL_SLOT)) {
    const statement = JSON.parse(row.wire).statement;
    const existing = stationSealMap.get(row.digest) ?? {
      digest: row.digest,
      sampleCount: statement.payload.sampleCount,
      sites: [],
      firstReceivedAt: row.received_at,
    };
    existing.sites.push(row.site);
    existing.firstReceivedAt = Math.min(existing.firstReceivedAt, row.received_at);
    stationSealMap.set(row.digest, existing);
  }
  const stationSeals = [...stationSealMap.values()].map((seal) => ({
    ...seal, sites: [...new Set(seal.sites)],
  }));
  let expectedCount = evaluation.evidence.declaredCount;
  let expectedSource = expectedCount === null ? null : 'canonical_seal';
  if (expectedCount === null && stationSeals.length) {
    const counts = new Set(stationSeals.map((seal) => seal.sampleCount));
    if (counts.size === 1) {
      expectedCount = stationSeals[0].sampleCount;
      expectedSource = 'station_seal';
    }
  }
  const coverageGaps = expectedCount === null
    ? []
    : missingRanges(expectedCount, canonicalSamples.map((row) => ({ slot: row.slot })));
  const backfill = buildBackfill(ledger, shipment, leg, coverageGaps, now);
  return {
    legId: leg.id,
    deviceId: leg.deviceId,
    window: { startsAt: leg.startsAt, endsAt: leg.endsAt },
    authority: timeline,
    stations: [...sites.values()],
    coverage: { expectedCount, source: expectedSource, stationSeals, gaps: coverageGaps },
    merged: {
      sealDigest: evaluation.evidence.sealDigest,
      sampleCount: evaluation.evidence.sampleCount,
      declaredCount: evaluation.evidence.declaredCount,
      missing: evaluation.evidence.missing,
      manifestMatches: evaluation.evidence.manifestMatches,
      quarantine: evaluation.quarantine,
      verifiable: evaluation.verifiable,
      eligible: evaluation.eligible,
      reasons: evaluation.reasons,
    },
    gaps: coverageGaps,
    backfill,
    unmergedReceipts,
  };
}

export function buildShipmentReception(ledger, registry, shipment, now) {
  const legs = shipment.legs.map((leg) => buildLegReception(ledger, registry, shipment, leg, now));
  const missingEvidenceLegs = legs
    .filter((view) => !view.merged.eligible)
    .map((view) => ({ legId: view.legId, reasons: view.merged.reasons, gaps: view.gaps }));
  const backfillOwners = legs.flatMap((view) =>
    view.backfill.flatMap((group) => group.entries.map((entry) => ({ legId: view.legId, ...entry }))));
  return {
    shipmentId: shipment.id,
    origin: shipment.origin,
    destination: shipment.destination,
    legs,
    missingEvidenceLegs,
    backfillOwners,
  };
}

export { stationMessageView };
