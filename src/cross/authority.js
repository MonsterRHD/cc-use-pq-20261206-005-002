import { randomUUID } from 'node:crypto';
import { MAX_SAMPLES } from '../wire/envelope.js';
import { Problem, identifier, malformed, timestamp } from '../wire/fields.js';
import { SEAL_SLOT } from '../chain/intake.js';

export const DEFAULT_SCOPE = Object.freeze({ seqFrom: 0, seqThrough: MAX_SAMPLES - 1, includeSeal: true });
const SCOPE_FIELDS = ['seqFrom', 'seqThrough', 'includeSeal', 'effectiveAt', 'note'];

export function normalizeScope(value = {}, { now } = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    malformed('scope must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!SCOPE_FIELDS.includes(key)) malformed('unknown scope field: ' + key);
  }
  const seqFrom = value.seqFrom === undefined ? DEFAULT_SCOPE.seqFrom : integerScope(value.seqFrom, 'seqFrom');
  const seqThrough = value.seqThrough === undefined
    ? DEFAULT_SCOPE.seqThrough : integerScope(value.seqThrough, 'seqThrough');
  if (seqFrom > seqThrough) malformed('seqFrom must not exceed seqThrough');
  const includeSeal = value.includeSeal === undefined ? true : booleanFlag(value.includeSeal, 'includeSeal');
  const effectiveAt = value.effectiveAt === undefined || value.effectiveAt === null
    ? now : timestamp(value.effectiveAt, 'effectiveAt');
  const note = value.note === undefined ? '' : value.note;
  if (typeof note !== 'string' || note.length > 240 || /[\p{Cc}\p{Cs}]/u.test(note)) {
    malformed('note must be at most 240 characters without control characters');
  }
  return { seqFrom, seqThrough, includeSeal, effectiveAt, note };
}

function integerScope(value, label) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < 0 || value > MAX_SAMPLES - 1) {
    malformed(label + ' must be an integer between 0 and ' + (MAX_SAMPLES - 1));
  }
  return value;
}

function booleanFlag(value, label) {
  if (typeof value !== 'boolean') malformed(label + ' must be a boolean');
  return value;
}

function pickScope(body) {
  const scope = {};
  for (const key of SCOPE_FIELDS) {
    if (Object.hasOwn(body, key)) scope[key] = body[key];
  }
  return scope;
}

export function scopeCovers(scope, slot) {
  if (slot === SEAL_SLOT) return Boolean(scope.includeSeal);
  return slot >= scope.seqFrom && slot <= scope.seqThrough;
}

function rowScope(row) {
  return { seqFrom: row.seq_from, seqThrough: row.seq_through, includeSeal: row.include_seal === 1 };
}

function transferRevokes(transfer, site, slot, at) {
  return transfer.from_site === site && transfer.effective_at <= at &&
    scopeCovers(rowScope(transfer), slot);
}

/**
 * Resolve whether `site` may issue a cache-release receipt for `slot` at `at`.
 *
 * Positive authority comes from the route default (the leg arrival station owns
 * the whole window), recorded grants, and transfers (which confer the scope on
 * the destination site). A transfer also revokes the giver site for the same
 * scope from its effective time. History rows are never rewritten, so receipts
 * already issued keep their original responsible site.
 */
export function authorityForSite(ledger, shipment, leg, site, slot, at) {
  const grants = ledger.grantsForLeg(shipment.id, leg.id);
  const transfers = ledger.transfersForLeg(shipment.id, leg.id);
  let positive = false;
  let positiveAt = -1;
  let grantId = null;
  let winningScope = null;

  if (site === leg.to && leg.startsAt <= at && scopeCovers(DEFAULT_SCOPE, slot)) {
    positive = true;
    positiveAt = leg.startsAt;
    grantId = 'route-default:' + leg.id;
    winningScope = { ...DEFAULT_SCOPE };
  }
  for (const grant of grants) {
    if (grant.site === site && grant.effective_at <= at && scopeCovers(rowScope(grant), slot) &&
        grant.effective_at >= positiveAt) {
      positive = true;
      positiveAt = grant.effective_at;
      grantId = grant.id;
      winningScope = rowScope(grant);
    }
  }
  for (const transfer of transfers) {
    if (transfer.to_site === site && transfer.effective_at <= at &&
        scopeCovers(rowScope(transfer), slot) && transfer.effective_at >= positiveAt) {
      positive = true;
      positiveAt = transfer.effective_at;
      grantId = transfer.id;
      winningScope = rowScope(transfer);
    }
  }
  if (!positive) return { authorized: false, holder: currentHolderForSlot(ledger, shipment, leg, slot, at) };
  for (const transfer of transfers) {
    if (transferRevokes(transfer, site, slot, at)) {
      return { authorized: false, holder: currentHolderForSlot(ledger, shipment, leg, slot, at) };
    }
  }
  return { authorized: true, holder: site, grantId, scope: winningScope };
}

/** The site that currently holds the slot, used in refusal explanations. */
export function currentHolderForSlot(ledger, shipment, leg, slot, at) {
  const grants = ledger.grantsForLeg(shipment.id, leg.id);
  const transfers = ledger.transfersForLeg(shipment.id, leg.id);
  const candidates = [];
  if (leg.startsAt <= at && scopeCovers(DEFAULT_SCOPE, slot)) {
    candidates.push({ site: leg.to, at: leg.startsAt, order: -1 });
  }
  for (const grant of grants) {
    if (grant.effective_at <= at && scopeCovers(rowScope(grant), slot)) {
      candidates.push({ site: grant.site, at: grant.effective_at, order: 1 });
    }
  }
  for (const transfer of transfers) {
    if (transfer.effective_at <= at && scopeCovers(rowScope(transfer), slot)) {
      candidates.push({ site: transfer.to_site, at: transfer.effective_at, order: 2 });
    }
  }
  const alive = candidates.filter((candidate) =>
    !transfers.some((transfer) => transferRevokes(transfer, candidate.site, slot, at)));
  if (!alive.length) return null;
  alive.sort((a, b) => b.at - a.at || b.order - a.order);
  return alive[0].site;
}

/** True when `site` currently holds every slot of `scope` at `at`. */
export function siteHoldsScope(ledger, shipment, leg, site, scope, at) {
  for (let slot = scope.seqFrom; slot <= scope.seqThrough; slot++) {
    if (!authorityForSite(ledger, shipment, leg, site, slot, at).authorized) return false;
  }
  if (scope.includeSeal && !authorityForSite(ledger, shipment, leg, site, SEAL_SLOT, at).authorized) {
    return false;
  }
  return true;
}

export function transferView(row) {
  if (!row) return null;
  return {
    id: row.id,
    requestId: row.request_id,
    shipmentId: row.shipment,
    legId: row.leg,
    fromSite: row.from_site,
    toSite: row.to_site,
    seqFrom: row.seq_from,
    seqThrough: row.seq_through,
    includeSeal: row.include_seal === 1,
    effectiveAt: row.effective_at,
    requestedBy: row.requested_by,
    note: row.note,
    createdAt: row.created_at,
  };
}

export function grantView(row) {
  if (!row) return null;
  return {
    id: row.id,
    requestId: row.request_id,
    shipmentId: row.shipment,
    legId: row.leg,
    site: row.site,
    seqFrom: row.seq_from,
    seqThrough: row.seq_through,
    includeSeal: row.include_seal === 1,
    effectiveAt: row.effective_at,
    createdAt: row.created_at,
    origin: row.origin,
    transferId: row.transfer_id,
    note: row.note,
  };
}

/**
 * Management authorization for moving confirmation scope. A dedicated
 * `transfer` capability at a route site suffices; the route origin issuer may
 * also arrange handovers because it already carries the release duty.
 */
export function requireAuthorityManager(operator, shipment) {
  const atRouteSite = shipment.sites.has(operator.site);
  const canTransfer = operator.capabilities.includes('transfer') && atRouteSite;
  const isOriginIssuer = operator.site === shipment.origin && operator.capabilities.includes('issue');
  if (!canTransfer && !isOriginIssuer) {
    throw new Problem(403, 'operator_scope_denied',
      'the operator may not transfer station confirmation authority for this route');
  }
}

function validateEffectiveWindow(scope, leg, registry, now) {
  if (scope.effectiveAt < leg.startsAt) {
    throw new Problem(422, 'transfer_before_leg_start',
      'confirmation scope cannot be moved before the leg observation window starts');
  }
  if (scope.effectiveAt > now + registry.futureSkewMs) {
    throw new Problem(422, 'transfer_in_future', 'the transfer effective time exceeds the allowed clock skew');
  }
}

function sameScope(a, b) {
  return a.toSite === b.toSite && a.fromSite === b.fromSite &&
    a.seqFrom === b.seqFrom && a.seqThrough === b.seqThrough &&
    a.includeSeal === b.includeSeal && a.effectiveAt === b.effectiveAt;
}

export function recordGrant(ledger, registry, shipment, leg, operator, payload, now) {
  const body = payload ?? {};
  for (const key of Object.keys(body)) {
    if (!['requestId', 'site', ...SCOPE_FIELDS].includes(key)) {
      malformed('unknown grant field: ' + key);
    }
  }
  const requestId = identifier(body.requestId, 'grant.requestId');
  const site = identifier(body.site, 'grant.site');
  if (!registry.sites.has(site)) throw new Problem(400, 'unknown_site', 'the station is not registered: ' + site);
  const scope = normalizeScope(pickScope(body), { now });
  validateEffectiveWindow(scope, leg, registry, now);
  const existing = ledger.grantByRequest(shipment.id, leg.id, requestId);
  if (existing) {
    const view = grantView(existing);
    const same = existing.site === site && existing.seq_from === scope.seqFrom &&
      existing.seq_through === scope.seqThrough && existing.include_seal === Number(scope.includeSeal) &&
      existing.effective_at === scope.effectiveAt;
    if (!same || existing.request_id !== requestId) {
      throw new Problem(409, 'grant_request_conflict', 'the request ID is bound to different grant details');
    }
    return { replayed: true, grant: view };
  }
  const grant = {
    id: 'grant-' + randomUUID(),
    shipment: shipment.id,
    leg: leg.id,
    requestId,
    site,
    ...scope,
    includeSeal: scope.includeSeal,
    createdAt: now,
    origin: 'grant',
    transferId: null,
    note: scope.note,
  };
  const row = ledger.saveGrant(grant);
  ledger.appendAudit(shipment.id, 'confirmation_grant_recorded', operator.id, now, {
    legId: leg.id, requestId, site, seqFrom: scope.seqFrom, seqThrough: scope.seqThrough,
    includeSeal: scope.includeSeal, effectiveAt: scope.effectiveAt, grantId: row.id,
  });
  return { replayed: false, grant: grantView(row) };
}

export function recordTransfer(ledger, registry, shipment, leg, operator, payload, now) {
  const body = payload ?? {};
  for (const key of Object.keys(body)) {
    if (!['requestId', 'fromSite', 'toSite', ...SCOPE_FIELDS].includes(key)) {
      malformed('unknown transfer field: ' + key);
    }
  }
  const requestId = identifier(body.requestId, 'transfer.requestId');
  const toSite = identifier(body.toSite, 'transfer.toSite');
  if (!registry.sites.has(toSite)) {
    throw new Problem(400, 'unknown_site', 'the destination station is not registered: ' + toSite);
  }
  let fromSite = null;
  if (body.fromSite !== undefined && body.fromSite !== null && body.fromSite !== '') {
    fromSite = identifier(body.fromSite, 'transfer.fromSite');
    if (!registry.sites.has(fromSite)) {
      throw new Problem(400, 'unknown_site', 'the source station is not registered: ' + fromSite);
    }
  }
  const scope = normalizeScope(pickScope(body), { now });
  validateEffectiveWindow(scope, leg, registry, now);

  const existing = ledger.transferByRequest(shipment.id, leg.id, requestId);
  if (existing) {
    const proposed = { fromSite, toSite, ...scope };
    if (!sameScope(transferView(existing), proposed)) {
      throw new Problem(409, 'transfer_request_conflict',
        'the request ID is bound to different transfer details');
    }
    return { replayed: true, transfer: transferView(existing) };
  }

  if (fromSite && !siteHoldsScope(ledger, shipment, leg, fromSite, scope, scope.effectiveAt)) {
    throw new Problem(409, 'transfer_scope_not_held',
      'the source station does not currently confirm the whole requested reception scope', {
        fromSite, legId: leg.id, scope: {
          seqFrom: scope.seqFrom, seqThrough: scope.seqThrough, includeSeal: scope.includeSeal,
        },
      });
  }

  const transfer = {
    id: 'xfer-' + randomUUID(),
    shipment: shipment.id,
    leg: leg.id,
    requestId,
    fromSite,
    toSite,
    ...scope,
    requestedBy: operator.id,
    createdAt: now,
  };
  const row = ledger.saveTransfer(transfer);
  // The conferral is recorded as a positive grant lineage; revocation of the
  // giver is derived from the transfer row itself by authorityForSite.
  const grant = ledger.saveGrant({
    id: 'grant-' + randomUUID(),
    shipment: shipment.id,
    leg: leg.id,
    requestId: 'transfer:' + requestId,
    site: toSite,
    ...scope,
    createdAt: now,
    origin: 'transfer',
    transferId: row.id,
    note: scope.note,
  });
  ledger.appendAudit(shipment.id, 'confirmation_transferred', operator.id, now, {
    legId: leg.id,
    requestId,
    transferId: row.id,
    fromSite,
    toSite,
    seqFrom: scope.seqFrom,
    seqThrough: scope.seqThrough,
    includeSeal: scope.includeSeal,
    effectiveAt: scope.effectiveAt,
    grantId: grant.id,
  });
  return { replayed: false, transfer: transferView(row), grant: grantView(grant) };
}

export function authorityTimeline(ledger, shipment, leg) {
  return {
    grants: ledger.grantsForLeg(shipment.id, leg.id).map(grantView),
    transfers: ledger.transfersForLeg(shipment.id, leg.id).map(transferView),
  };
}
